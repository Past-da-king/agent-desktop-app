/**
 * The ONE file transfer (devices/transfer-engine.ts): chunk frames over a link, resumable by index, idempotent by
 * transfer id, both directions, expiry with a reason, and a restart carrying on where it stopped.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

import { TransferInbox, TransferSource, chunkCount, sha256OfFile, type TransferChunk } from '../src/main/devices/file-transfer'
import { TransferEngine, describeTransfer, type TransferLink, type TransferRecord } from '../src/main/devices/transfer-engine'
import { waitFor } from '../../../packages/core/test/helpers'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function scratch(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), name))
  dirs.push(dir)
  return dir
}

/** A device at the other end: an inbox for what is pushed to it, and real files it serves for a pull. */
class Peer {
  readonly inbox: TransferInbox
  readonly source = new TransferSource()
  /** Chunks that arrive, by index, so a test can drop the link and see what was kept. */
  readonly kept = new Map<number, Buffer>()
  drops = 0
  down = false
  constructor(readonly directory: string) {
    this.inbox = new TransferInbox(join(directory, 'in'))
  }

  async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.down) throw new Error('link down')
    if (tool === 'receive_file') {
      const chunk = args as unknown as TransferChunk
      if (this.blockAt !== null && chunk.index === this.blockAt && !this.healed) throw new Error('link dropped')
      return this.inbox.accept(chunk, async (name) => {
        await mkdir(join(this.directory, 'received'), { recursive: true })
        const path = join(this.directory, 'received', name)
        return path
      })
    }
    if (tool === 'transfer_serve') {
      return this.source.read(String(args['path']), Number(args['index']))
    }
    throw new Error('unknown tool ' + tool)
  }
}

function linkTo(peer: Peer): TransferLink {
  return {
    can: () => !peer.down,
    call: (target, tool, args) => peer.call(tool, args),
    name: () => 'the phone',
  }
}

function bytesOf(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) % 251
  return bytes
}

it('a chunk stored twice is kept once, and the file is checked against its sha256', async () => {
  const dir = await scratch('agent-inbox-')
  const inbox = new TransferInbox(dir)
  const bytes = bytesOf(600 * 1024)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const total = chunkCount(bytes.length)
  expect(total).toBe(3)
  const first = await inbox.receive({ transferId: '11111111-1111-4111-8111-111111111111', index: 0, name: 'a.bin', size: bytes.length, sha256, total, dataBase64: bytes.subarray(0, 262144).toString('base64') })
  expect(first).toMatchObject({ status: 'partial', nextIndex: 1, bytes: 262144 })
  // The same chunk again (its answer was lost): stored once, progress unchanged.
  expect(await inbox.receive({ transferId: '11111111-1111-4111-8111-111111111111', index: 0, dataBase64: bytes.subarray(0, 262144).toString('base64') })).toMatchObject({ status: 'partial', nextIndex: 1, bytes: 262144 })
  await inbox.receive({ transferId: '11111111-1111-4111-8111-111111111111', index: 1, dataBase64: bytes.subarray(262144, 524288).toString('base64') })
  const done = await inbox.receive({ transferId: '11111111-1111-4111-8111-111111111111', index: 2, dataBase64: bytes.subarray(524288).toString('base64') })
  expect(done).toMatchObject({ status: 'received', bytes: bytes.length })
})

it('a corrupted last chunk is refused with a hash mismatch instead of a half file', async () => {
  const dir = await scratch('agent-inbox-bad-')
  const inbox = new TransferInbox(dir)
  const bytes = bytesOf(300 * 1024)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const total = 2
  await inbox.receive({ transferId: '22222222-2222-4222-8222-222222222222', index: 0, name: 'a.bin', size: bytes.length, sha256, total, dataBase64: bytes.subarray(0, 262144).toString('base64') })
  expect(await inbox.receive({ transferId: '22222222-2222-4222-8222-222222222222', index: 1, dataBase64: Buffer.alloc(bytes.length - 262144, 9).toString('base64') })).toEqual({ status: 'hash_mismatch' })
})

it('pushes a 5 MB file, resumes after the link drops at chunk 3 and delivers identical bytes', async () => {
  const dir = await scratch('agent-push-')
  const peer = new Peer(join(dir, 'peer'))
  peer.blockAt = 3
  const source = join(dir, 'big.bin')
  const bytes = bytesOf(5 * 1024 * 1024)
  await writeFile(source, bytes)
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), retryBaseMs: 1, sleep: async () => undefined })
  const record = await engine.push(source, 'phone', 'big.bin')
  await engine.tick()
  const afterDrop = await engine.status(record.id)
  // The chunk that was lost is not counted: the engine keeps the record and carries on from what the phone holds.
  expect(['queued', 'active']).toContain(afterDrop.status)
  expect(afterDrop.bytes).toBeLessThan(bytes.length)
  peer.healed = true
  await engine.tick()
  const delivered = await engine.status(record.id)
  expect(delivered.status).toBe('delivered')
  expect(delivered.bytes).toBe(bytes.length)
  const saved = await readFile(delivered.savedTo)
  expect(createHash('sha256').update(saved).digest('hex')).toBe(await sha256OfFile(source))
})

it('resumes a push after the process restarts, from the offset the receiver holds', async () => {
  const dir = await scratch('agent-restart-')
  const peer = new Peer(join(dir, 'peer'))
  const source = join(dir, 'big.bin')
  const bytes = bytesOf(2 * 1024 * 1024)
  await writeFile(source, bytes)
  // Two wide chunks: the second one is dropped, so the restart resumes at the offset the phone holds.
  peer.blockAt = 1
  const first = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), retryBaseMs: 1, sleep: async () => undefined, concurrency: 1 })
  const record = await first.push(source, 'phone', 'big.bin')
  await first.tick()
  const before = await first.status(record.id)
  expect(before.status).not.toBe('delivered')
  // A new process on the same folder: the record is read back and the file carries on.
  peer.healed = true
  const second = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), retryBaseMs: 1, sleep: async () => undefined })
  await second.tick()
  const done = await second.status(record.id)
  expect(done.status).toBe('delivered')
  expect(await readFile(done.savedTo, 'utf8').then((text) => text.length)).toBe(bytes.length)
})

it('a transfer nobody collects expires with a reason instead of sitting queued', async () => {
  const dir = await scratch('agent-expire-')
  const peer = new Peer(join(dir, 'peer'))
  const source = join(dir, 'small.txt')
  await writeFile(source, 'hello')
  let now = 1_000_000
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), ttlMs: 60_000, now: () => now })
  const record = await engine.push(source, 'phone', 'small.txt')
  peer.down = true
  now += 30_000
  await engine.tick()
  const waiting = await engine.status(record.id)
  expect(waiting.status).toBe('queued')
  expect(waiting.reason).toContain('Waiting for')
  now += 61_000
  await engine.tick()
  const expired = await engine.status(record.id)
  expect(expired.status).toBe('expired')
  expect(expired.reason).toContain('Nothing was delivered')
})

it('a transfer that keeps making progress never expires, however long it takes', async () => {
  const dir = await scratch('agent-slow-')
  const peer = new Peer(join(dir, 'peer'))
  const source = join(dir, 'big.bin')
  await writeFile(source, bytesOf(1024 * 1024))
  let now = 1_000_000
  const engine = new TransferEngine({
    directory: join(dir, 'me'), selfId: () => 'me', ttlMs: 10_000, now: () => now, sleep: async () => undefined,
    link: () => ({
      can: () => true,
      // Each chunk takes "15 seconds" of wall clock: longer than the TTL, every time.
      call: async (_t, tool, args) => { now += 15_000; return peer.call(tool, args) },
    }),
  })
  const record = await engine.push(source, 'phone', 'big.bin')
  for (let i = 0; i < 4; i++) await engine.tick()
  expect((await engine.status(record.id)).status).toBe('delivered')
})

it('pulls a 3 MB file from the other device and lands it byte-identical here', async () => {
  const dir = await scratch('agent-pull-')
  const peer = new Peer(join(dir, 'peer'))
  await mkdir(join(peer.directory, 'files'), { recursive: true })
  const remote = join(peer.directory, 'files', 'report.bin')
  const bytes = bytesOf(3 * 1024 * 1024)
  await writeFile(remote, bytes)
  peer.down = false
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), retryBaseMs: 1, sleep: async () => undefined })
  const record = await engine.pull('phone', remote, join(dir, 'here.bin'))
  let calls = 0
  const flaky: TransferLink = {
    can: () => true,
    call: async (target, tool, args) => {
      calls += 1
      if (calls === 4) throw new Error('link dropped')
      return peer.call(tool, args)
    },
    name: () => 'the phone',
  }
  const resuming = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => flaky, retryBaseMs: 1, sleep: async () => undefined })
  await resuming.tick()
  await resuming.tick()
  const done = await resuming.status(record.id)
  expect(done.status).toBe('delivered')
  expect(await sha256OfFile(join(dir, 'here.bin'))).toBe(createHash('sha256').update(bytes).digest('hex'))
  expect(done.bytes).toBe(bytes.length)
})

it('a pull whose file changed on the other side fails with a reason rather than keeping wrong bytes', async () => {
  const dir = await scratch('agent-pull-bad-')
  const peer = new Peer(join(dir, 'peer'))
  await mkdir(join(peer.directory, 'files'), { recursive: true })
  const remote = join(peer.directory, 'files', 'doc.bin')
  await writeFile(remote, bytesOf(400 * 1024))
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), sleep: async () => undefined })
  const record = await engine.pull('phone', remote, join(dir, 'here.bin'))
  // The file changes after the first chunk was served: the sha256 of the whole no longer matches the parts.
  const original = peer.call.bind(peer)
  let served = 0
  peer.call = async (tool, args) => {
    if (tool === 'transfer_serve' && served++ === 0) {
      const first = await original(tool, args)
      await writeFile(remote, Buffer.alloc(400 * 1024, 1))
      return first
    }
    return original(tool, args)
  }
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('failed')
  expect(done.reason).toMatch(/changed|hash|mismatch/i)
})

it('a record says what it is doing in one line a person can read', async () => {
  const dir = await scratch('agent-describe-')
  const record: TransferRecord = {
    id: '33333333-3333-4333-8333-333333333333', direction: 'push', from: 'me', to: 'phone', name: 'photo.jpg', size: 1000, sha256: '', chunkSize: 256 * 1024,
    total: 1, source: '', remotePath: '', targetPath: '', nextIndex: 0, bytes: 500, status: 'active', reason: '', attempts: 0, createdAt: 0, updatedAt: 0, expiresAt: 0, savedTo: '',
  }
  expect(describeTransfer(record)).toContain('photo.jpg to phone: active 50%')
  expect(describeTransfer({ ...record, status: 'expired', reason: 'Nothing was delivered.' })).toContain('(Nothing was delivered.)')
  void dir
  void stat
})

it('chunks travel in a wave, so the answer time of one chunk no longer sets the speed of the file', async () => {
  const dir = await scratch('agent-window-')
  const peer = new Peer(join(dir, 'peer'))
  const source = join(dir, 'wave.bin')
  const bytes = bytesOf(8 * 1024 * 1024)
  await writeFile(source, bytes)
  const state = { inFlight: 0, most: 0 }
  const link: TransferLink = {
    can: () => true,
    async call(target, tool, args) {
      state.inFlight += 1
      state.most = Math.max(state.most, state.inFlight)
      try {
        // The phone takes about three seconds to answer a chunk on a relayed link; a tenth of that is enough to show
        // the difference between one at a time and eight at once.
        await new Promise((resolve) => setTimeout(resolve, 120))
        return await peer.call(tool, args)
      } finally {
        state.inFlight -= 1
      }
    },
    name: () => 'the phone',
  }
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => link, retryBaseMs: 1, sleep: async () => undefined, concurrency: 1 })
  const record = await engine.push(source, 'phone', 'wave.bin')
  expect(record.total).toBe(8)
  const started = Date.now()
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('delivered')
  expect(done.bytes).toBe(bytes.length)
  // Eight chunks in one wave: about one answer time, not eight of them.
  expect(state.most).toBeGreaterThan(4)
  expect(Date.now() - started).toBeLessThan(600)
  expect(createHash('sha256').update(await readFile(done.savedTo)).digest('hex')).toBe(await sha256OfFile(source))
})

it('a 200 MB file goes through in chunks without the record ever leaving active', async () => {
  const dir = await scratch('agent-200mb-')
  const peer = new Peer(join(dir, 'peer'))
  const source = join(dir, 'huge.bin')
  const size = 200 * 1024 * 1024
  await writeFile(source, Buffer.alloc(size, 7))
  const engine = new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => linkTo(peer), sleep: async () => undefined, concurrency: 1 })
  const record = await engine.push(source, 'phone', 'huge.bin')
  // 1 MiB chunks by default now (the phone takes them, and it makes 200 MB 200 round trips instead of 800).
  expect(record.total).toBe(size / (1024 * 1024))
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('delivered')
  expect(done.bytes).toBe(size)
  expect((await stat(done.savedTo)).size).toBe(size)
  await waitFor(async () => (await readFile(done.savedTo)).length === size, 30_000)
}, 120_000)

it('backs off escaped transfer errors so a broken transfer does not occupy every tick', async () => {
  const dir = await scratch('agent-transfer-retry-')
  const peer = new Peer(join(dir, 'peer'))
  const errors: string[] = []
  let now = 1000
  let linked = false
  let attempts = 0
  const engine = new TransferEngine({
    directory: join(dir, 'me'), selfId: () => 'me', now: () => now,
    link: () => {
      attempts++
      return linked ? linkTo(peer) : null
    },
    log: (message) => errors.push(message),
  })
  const record = await engine.pull('peer', '/missing')
  const before = errors.length
  await engine.tick()
  expect(errors.length).toBeGreaterThan(0)
  expect(errors.length).toBeLessThanOrEqual(before + 1)
  const afterFailure = attempts
  await engine.tick()
  expect(attempts).toBe(afterFailure)
  now += 30_000
  linked = true
  peer.down = true
  await engine.tick()
  expect(attempts).toBeGreaterThan(afterFailure)
  expect((await engine.get(record.id)).status).toBe('queued')
})
