/**
 * A mixed-version pair, the way it actually happened (11 Dec 2026): the node was on 0.2.184, his PC still on 0.2.183,
 * and a helper's send_file left a 0-byte file on the PC which was then called a delivery.
 *
 * What must hold now: an older device is recognised before a chunk is tried on it, a file it can take goes the one
 * piece way and its size is checked, one it cannot take fails with a reason a person can act on, and a receiver's
 * "received" is never believed when the bytes do not add up.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

import { runFileReceive } from '../src/main/devices/device-tool-host'
import { sha256OfFile } from '../src/main/devices/file-transfer'
import { TransferEngine, receiptProblem, type TransferLink } from '../src/main/devices/transfer-engine'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function scratch(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), name))
  dirs.push(dir)
  return dir
}

function bytesOf(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) % 251
  return bytes
}

/** A device on 0.2.183: file_receive (a whole file, up to 16 MB) and nothing else in the file group. */
class OldPeer {
  readonly received: Array<{ name: string; size: number; path: string }> = []
  /** The answer it gives to a chunk, when a test wants it to lie. */
  lie: ((args: Record<string, unknown>) => unknown) | null = null
  constructor(readonly directory: string, readonly tools: string[] = ['file_send', 'file_receive'], readonly version = '0.2.183') {}

  async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (tool === 'file_receive') {
      const name = typeof args['name'] === 'string' ? args['name'] : ''
      const data = typeof args['data'] === 'string' ? Buffer.from(args['data'], 'base64') : Buffer.alloc(0)
      await mkdir(join(this.directory, 'received'), { recursive: true })
      const path = join(this.directory, 'received', name)
      await writeFile(path, data)
      this.received.push({ name, size: data.length, path })
      return JSON.stringify({ type: 'file', path, size: data.length })
    }
    if (tool === 'receive_file') {
      if (this.lie !== null) return this.lie(args)
      throw new Error('receive_file is not shared on this device.')
    }
    if (tool === 'transfer_serve') throw new Error('transfer_serve is not shared on this device.')
    throw new Error('unknown tool ' + tool)
  }
}

function linkTo(peer: OldPeer, known = true): TransferLink {
  return {
    can: () => true,
    call: (_target, tool, args) => peer.call(tool, args),
    name: () => 'DESKTOP-MSHPVRG',
    tools: () => (known ? peer.tools : null),
    versionOf: () => (known ? peer.version : null),
  }
}

async function engineFor(dir: string, link: TransferLink): Promise<TransferEngine> {
  return new TransferEngine({ directory: join(dir, 'me'), selfId: () => 'me', link: () => link, retryBaseMs: 1, sleep: async () => undefined, concurrency: 1 })
}

it('a small file to a 0.2.183 device goes the one-piece way, and its bytes are checked', async () => {
  const dir = await scratch('mixed-old-')
  const peer = new OldPeer(join(dir, 'pc'))
  const source = join(dir, 'note.txt')
  const bytes = bytesOf(30 * 1024)
  await writeFile(source, bytes)
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'pc', 'note.txt')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('delivered')
  expect(done.bytes).toBe(bytes.length)
  expect(done.reason).toBe('')
  expect(peer.received).toHaveLength(1)
  expect(peer.received[0]?.size).toBe(bytes.length)
  expect(createHash('sha256').update(await readFile(peer.received[0]!.path)).digest('hex')).toBe(await sha256OfFile(source))
  expect(done.savedTo).toBe(peer.received[0]?.path)
})

it('a file too big for the old device fails at once with the version gap, and nothing is written there', async () => {
  const dir = await scratch('mixed-big-')
  const peer = new OldPeer(join(dir, 'pc'))
  const source = join(dir, 'big.bin')
  await writeFile(source, bytesOf(17 * 1024 * 1024))
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'pc', 'big.bin')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('failed')
  expect(done.reason).toContain('0.2.183')
  expect(done.reason).toContain('16 MB')
  expect(done.reason).toContain('Nothing was delivered')
  expect(peer.received).toHaveLength(0)
})

it('a device that claims chunks but refuses them falls back to the one-piece path', async () => {
  const dir = await scratch('mixed-refuse-')
  // It says it takes chunks (a stale catalogue), and refuses the call the way 0.2.183 does.
  const peer = new OldPeer(join(dir, 'pc'), ['file_send', 'file_receive', 'receive_file'])
  const source = join(dir, 'note.txt')
  await writeFile(source, 'hello from the node')
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'pc', 'note.txt')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('delivered')
  expect(peer.received[0]?.size).toBe('hello from the node'.length)
})

it('a phone that has not listed its file tool yet is not mistaken for an old device', async () => {
  // After a node restart a phone's hello arrives in pieces: its tool list was empty of receive_file for a moment and a
  // 20 MB file was refused as "older version, 16 MB only" (11 Dec 2026). Only a 0.2.x desktop below 184 is old.
  const dir = await scratch('mixed-phone-')
  const peer = new OldPeer(join(dir, 'phone'), ['file_send'], '0.15.120')
  const source = join(dir, 'note.txt')
  await writeFile(source, 'twenty megabytes worth of nothing much')
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'phone', 'note.txt')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('delivered')
  expect(peer.received[0]?.size).toBe('twenty megabytes worth of nothing much'.length)
})

it('a receiver that answers 0 bytes for a real file is a failure, never a delivery', async () => {
  const dir = await scratch('mixed-zero-')
  const peer = new OldPeer(join(dir, 'pc'), ['file_send', 'receive_file'], '0.2.185')
  peer.lie = () => ({ status: 'received', bytes: 0, path: join(dir, 'pc', 'received', 'empty.txt') })
  const source = join(dir, 'note.txt')
  await writeFile(source, 'a file with content')
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'pc', 'note.txt')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('failed')
  expect(done.reason).toContain('0-byte')
  expect(done.savedTo).toBe('')
})

it('a receiver whose copy has another sha256 is a failure, never a delivery', async () => {
  const dir = await scratch('mixed-sha-')
  const peer = new OldPeer(join(dir, 'pc'), ['file_send', 'receive_file'], '0.2.185')
  peer.lie = () => ({ status: 'received', bytes: 'a file with content'.length, path: '/tmp/x', sha256: 'a'.repeat(64) })
  const source = join(dir, 'note.txt')
  await writeFile(source, 'a file with content')
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.push(source, 'pc', 'note.txt')
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('failed')
  expect(done.reason).toContain('sha256')
})

it('a pull from a 0.2.183 device says so instead of waiting for ever', async () => {
  const dir = await scratch('mixed-pull-')
  const peer = new OldPeer(join(dir, 'pc'))
  const engine = await engineFor(dir, linkTo(peer))
  const record = await engine.pull('pc', join(dir, 'pc', 'received', 'note.txt'))
  await engine.tick()
  const done = await engine.status(record.id)
  expect(done.status).toBe('failed')
  expect(done.reason).toContain('0.2.183')
})

it('receiptProblem names every way a receipt is not a delivery', () => {
  const record = { size: 100, sha256: 'b'.repeat(64) }
  expect(receiptProblem(record, { bytes: 100, path: '/x', sha256: 'b'.repeat(64) })).toBeNull()
  expect(receiptProblem(record, { bytes: 0, path: '/x' })).toContain('0-byte')
  expect(receiptProblem(record, { bytes: 99, path: '/x' })).toContain('99 of 100')
  expect(receiptProblem(record, { bytes: 100, path: '/x', sha256: 'c'.repeat(64) })).toContain('sha256')
  expect(receiptProblem(record, { bytes: 100, path: ' ' })).toContain('where the file is')
})

it('the one-piece receiver refuses a call with no bytes instead of writing an empty file', async () => {
  const dir = await scratch('mixed-receive-')
  const inbox = join(dir, 'received')
  await expect(runFileReceive(inbox, { name: 'file' })).rejects.toThrow(/needs the file's bytes/)
  await expect(runFileReceive(inbox, { name: 'file', data: '' })).rejects.toThrow(/empty file is not a delivery/)
  await expect(runFileReceive(inbox, { name: 'file', data: Buffer.from('four').toString('base64'), size: 9 })).rejects.toThrow(/Nothing was written/)
  const answer = JSON.parse(await runFileReceive(inbox, { name: 'note.txt', data: Buffer.from('four').toString('base64'), size: 4 })) as { path: string; size: number; sha256: string }
  expect(answer.size).toBe(4)
  expect(answer.sha256).toBe(createHash('sha256').update('four').digest('hex'))
  expect((await stat(answer.path)).size).toBe(4)
  // An explicitly empty file is still allowed, and only when the caller says so.
  const empty = JSON.parse(await runFileReceive(inbox, { name: 'empty.txt', data: '', size: 0 })) as { size: number }
  expect(empty.size).toBe(0)
})

it('uses advertised chunk reception on an iPhone reporting desktop version 0.2.0', async () => {
  const dir = await scratch('mixed-ios-')
  const peer = new OldPeer(join(dir, 'phone'), ['receive_file'], '0.2.0')
  const source = join(dir, 'note.txt')
  const payload = bytesOf(1024)
  await writeFile(source, payload)
  const calls: string[] = []
  const link = linkTo(peer)
  const engine = await engineFor(dir, {
    ...link,
    call: async (_target, tool, args) => {
      calls.push(tool)
      expect(Buffer.from(String(args['dataBase64']), 'base64')).toEqual(payload)
      return { status: 'received', path: '/received/note.txt', bytes: payload.length, sha256: await sha256OfFile(source) }
    },
  })
  const record = await engine.push(source, 'phone', 'note.txt')
  await engine.tick()
  expect(calls).toEqual(['receive_file'])
  expect(await engine.status(record.id)).toMatchObject({ status: 'delivered', bytes: payload.length })
})
