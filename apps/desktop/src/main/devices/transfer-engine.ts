/**
 * ONE file transfer for every device (Ayanda's list, item 15): a file moves between any two of his devices, and can
 * be pulled from any of them, over the device link's own request/reply - never a second protocol beside it.
 *
 * The chunk frame and the two things a peer is asked to do are the whole protocol:
 *
 *   put  -> receive_file    { transferId, index, dataBase64, name?, size?, sha256?, total? }
 *            <- { status: 'partial', nextIndex, bytes } | { status: 'received', bytes, path } | { status: 'hash_mismatch' }
 *   get  -> transfer_serve  { path, transferId, index }
 *            <- { status: 'chunk', index, dataBase64, name, size, sha256, total } | { status: 'end', size, sha256, total }
 *
 * Because every chunk is acknowledged by index, a transfer is resumable by construction: after a dropped link, a
 * sleep or a node restart the engine reads the record (what it sent, or what the receiver holds) and carries on from
 * there. It is idempotent by transfer id (the receiver stores a chunk index once), it reports progress to both ends,
 * it has no overall timeout (a slow 200 MB file is never "timed out", only a chunk attempt), and a transfer nobody
 * collects expires with a reason instead of sitting queued forever.
 */
import { randomUUID } from 'node:crypto'
import { open, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import {
  TRANSFER_CHUNK_SIZE,
  TransferInbox,
  TransferSource,
  chunkCount,
  isTransferId,
  sha256OfFile,
  type TransferChunk,
  type TransferReply,
} from './file-transfer'

/** A transfer nothing happened on for this long is expired with a reason (the "queued forever" complaint). */
export const TRANSFER_TTL_MS = 30 * 60_000
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 20_000
/** Consecutive chunk failures before the engine leaves the record queued for the next tick instead of spinning. */
const RETRY_GIVE_UP = 6

export type TransferDirection = 'push' | 'pull'
export type TransferStatus = 'queued' | 'active' | 'delivered' | 'failed' | 'expired'

export interface TransferRecord {
  id: string
  direction: TransferDirection
  /** The device the file came from (this node's id for a push). */
  from: string
  /** The device it is going to. */
  to: string
  name: string
  size: number
  sha256: string
  chunkSize: number
  total: number
  /** Push: the file here. */
  source: string
  /** Pull: the file on the other device. */
  remotePath: string
  /** Pull: where it lands here. */
  targetPath: string
  /** Next chunk index to move (push: to send, pull: to ask for). */
  nextIndex: number
  /** Bytes acknowledged so far. */
  bytes: number
  status: TransferStatus
  reason: string
  attempts: number
  createdAt: number
  updatedAt: number
  /** When nothing has moved for TRANSFER_TTL_MS the record expires, unless it keeps making progress. */
  expiresAt: number
  /** Where the finished file is, once delivered. */
  savedTo: string
}

/** What the engine needs from a link: can that device be reached now, and one request/reply to it. */
export interface TransferLink {
  can(target: string): boolean
  call(target: string, tool: string, args: Record<string, unknown>): Promise<unknown>
  /** A device's name, for the reason lines. */
  name?(target: string): string
}

export interface TransferEngineDeps {
  /** Where records and incoming chunks live (its own folder per node). */
  directory: string
  selfId: () => string
  link: () => TransferLink | null
  now?: () => number
  log?: (line: string, detail?: Record<string, unknown>) => void
  onProgress?: (record: TransferRecord) => void
  chunkSize?: number
  ttlMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  /** Tests shorten the pause between retries. */
  sleep?: (ms: number) => Promise<void>
  /** How many records one tick drives at once. */
  concurrency?: number
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

/**
 * A device's own words for a chunk answer, as this engine understands them. A phone sends an object; a computer sends
 * the same JSON as text (its tools answer with text), and older builds wrap it in { text } or { value }: all of them
 * are the one answer, so they are all read here rather than at each call site.
 */
export function normalize(reply: unknown): TransferReply {
  let answer = reply
  for (let depth = 0; depth < 3; depth++) {
    if (typeof answer === 'string') {
      const text = answer.trim()
      if (!text.startsWith('{')) throw new Error('The other device answered: ' + text.slice(0, 200))
      try {
        answer = JSON.parse(text) as unknown
      } catch {
        throw new Error('The other device answered something unreadable: ' + text.slice(0, 200))
      }
      continue
    }
    if (typeof answer === 'object' && answer !== null) {
      const wrapped = answer as Record<string, unknown>
      if (wrapped['status'] !== undefined) break
      const inner = wrapped['value'] ?? wrapped['text'] ?? wrapped['result']
      if (inner !== undefined) {
        answer = inner
        continue
      }
    }
    break
  }
  if (typeof answer !== 'object' || answer === null) throw new Error('The other device gave no answer')
  const value = answer as Record<string, unknown>
  const status = value['status']
  if (status === 'partial' && typeof value['nextIndex'] === 'number') {
    return { status: 'partial', nextIndex: value['nextIndex'], bytes: typeof value['bytes'] === 'number' ? value['bytes'] : 0 }
  }
  if (status === 'received' && typeof value['bytes'] === 'number') {
    return { status: 'received', bytes: value['bytes'], path: typeof value['path'] === 'string' ? value['path'] : '', ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}) }
  }
  if (status === 'hash_mismatch') return { status: 'hash_mismatch' }
  if (typeof value['error'] === 'string') throw new Error(value['error'])
  throw new Error('The other device answered ' + String(status))
}


/** What the tools and the hub need of the engine (one queue for every device and both directions). */
export interface TransferQueue {
  enqueue(path: string, target: string, name?: string): Promise<TransferRecord>
  pull(target: string, remotePath: string, saveTo?: string, name?: string): Promise<TransferRecord>
  tick(): Promise<void>
  status(id: string): Promise<TransferRecord>
  find(id: string): Promise<TransferRecord | null>
  list(): Promise<TransferRecord[]>
}

export class TransferEngine implements TransferQueue {
  private readonly recordsDir: string
  private readonly inboxDir: string
  private readonly inbox: TransferInbox
  private readonly source: TransferSource
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly chunkSize: number
  private readonly ttlMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private running = false
  private readonly active = new Set<string>()

  constructor(private readonly deps: TransferEngineDeps) {
    this.recordsDir = join(deps.directory, 'out')
    this.inboxDir = join(deps.directory, 'in')
    this.inbox = new TransferInbox(this.inboxDir)
    this.chunkSize = deps.chunkSize ?? TRANSFER_CHUNK_SIZE
    this.source = new TransferSource(this.chunkSize)
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? realSleep
    this.ttlMs = deps.ttlMs ?? TRANSFER_TTL_MS
    this.retryBaseMs = deps.retryBaseMs ?? RETRY_BASE_MS
    this.retryMaxMs = deps.retryMaxMs ?? RETRY_MAX_MS
  }

  /** Where pulled files land when the caller named no place. */
  get pulledDir(): string {
    return join(this.deps.directory, 'pulled')
  }

  // ---- records -------------------------------------------------------------------------------------------------

  private path(id: string): string {
    if (!isTransferId(id)) throw new Error('Invalid transfer id')
    return join(this.recordsDir, id + '.json')
  }

  async save(record: TransferRecord): Promise<void> {
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 })
    const path = this.path(record.id)
    const temp = path + '.' + randomUUID() + '.tmp'
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
    await rename(temp, path)
    this.deps.onProgress?.(record)
  }

  async get(id: string): Promise<TransferRecord> {
    return JSON.parse(await readFile(this.path(id), 'utf8')) as TransferRecord
  }

  async find(id: string): Promise<TransferRecord | null> {
    try {
      return await this.get(id)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Every record this node made, newest first. */
  async list(): Promise<TransferRecord[]> {
    let files: string[]
    try {
      files = await readdir(this.recordsDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const rows: TransferRecord[] = []
    for (const file of files) {
      if (!/^[0-9a-f-]{36}\.json$/.test(file)) continue
      try {
        rows.push(JSON.parse(await readFile(join(this.recordsDir, file), 'utf8')) as TransferRecord)
      } catch {
        // A half-written record is not a transfer.
      }
    }
    return rows.sort((a, b) => b.createdAt - a.createdAt)
  }

  // ---- starting a transfer -------------------------------------------------------------------------------------

  /** Send a local file to a device. Resolves with the record; the move happens in the background. */
  async push(path: string, target: string, name = ''): Promise<TransferRecord> {
    if (target === '' || target === this.deps.selfId()) throw new Error('That file is already on this computer.')
    const info = await stat(path)
    if (!info.isFile()) throw new Error('That is not a file: ' + path)
    const shown = (name.trim() !== '' ? name.trim() : basename(path)).slice(0, 200)
    const at = this.now()
    const record: TransferRecord = {
      id: randomUUID(),
      direction: 'push',
      from: this.deps.selfId(),
      to: target,
      name: shown,
      size: info.size,
      sha256: await sha256OfFile(path),
      chunkSize: this.chunkSize,
      total: chunkCount(info.size, this.chunkSize),
      source: path,
      remotePath: '',
      targetPath: '',
      nextIndex: 0,
      bytes: 0,
      status: 'queued',
      reason: '',
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      expiresAt: at + this.ttlMs,
      savedTo: '',
    }
    await this.save(record)
    this.deps.log?.('file transfer queued', { id: record.id, to: target, name: shown, size: record.size })
    return record
  }

  /** The tools' own read of one record (the old queue's name). */
  status(id: string): Promise<TransferRecord> {
    return this.get(id)
  }

  /** The tools' own name for a push (kept so every caller of the old queue still works). */
  enqueue(path: string, target: string, name = ''): Promise<TransferRecord> {
    return this.push(path, target, name)
  }

  /**
   * Ask a device for one of its files. The record starts without a size: the first served chunk carries the whole
   * file's name, size and sha256, so the puller never has to trust (or ask for) anything else.
   */
  async pull(target: string, remotePath: string, saveTo = '', name = ''): Promise<TransferRecord> {
    if (target === '' || target === this.deps.selfId()) throw new Error('That file is already on this computer.')
    const id = randomUUID()
    const shown = name.trim() !== '' ? name.trim() : basename(remotePath)
    const at = this.now()
    const record: TransferRecord = {
      id,
      direction: 'pull',
      from: target,
      to: this.deps.selfId(),
      name: shown === '' ? 'file' : shown,
      size: 0,
      sha256: '',
      chunkSize: this.chunkSize,
      total: 0,
      source: '',
      remotePath,
      targetPath: saveTo.trim() !== '' ? saveTo.trim() : join(this.pulledDir, id, shown === '' ? 'file' : shown),
      nextIndex: 0,
      bytes: 0,
      status: 'queued',
      reason: '',
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      expiresAt: at + this.ttlMs,
      savedTo: '',
    }
    await this.save(record)
    this.deps.log?.('file pull queued', { id: record.id, from: target, path: remotePath })
    return record
  }

  /** Stop moving it. A partly sent file stays where it is on either end; nothing is deleted on the other side. */
  async cancel(id: string): Promise<TransferRecord> {
    const record = await this.get(id)
    if (record.status === 'delivered') return record
    record.status = 'failed'
    record.reason = 'Cancelled before it finished.'
    record.updatedAt = this.now()
    await this.save(record)
    return record
  }

  // ---- the receiving end --------------------------------------------------------------------------------------

  /** A chunk from another device (push). Answers the sender with where to carry on from. */
  async receive(chunk: TransferChunk): Promise<TransferReply> {
    return this.inbox.receive(chunk)
  }

  /** A puller asks for one chunk of a local file. */
  async serve(path: string, index: number): Promise<unknown> {
    return this.source.read(path, index)
  }

  // ---- driving ------------------------------------------------------------------------------------------------

  /**
   * Move everything that can move now. Safe to call from a timer, a tool, or after a restart: each record carries its
   * own progress, so a tick never restarts a transfer from zero.
   */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const now = this.now()
      const rows = await this.list()
      const ready: TransferRecord[] = []
      for (const record of rows) {
        if (record.status === 'delivered' || record.status === 'failed' || record.status === 'expired') continue
        // Progressing is proved by an update: a 200 MB file on a slow link keeps moving and never expires.
        if (now - record.updatedAt >= this.ttlMs) {
          record.status = 'expired'
          record.reason = /^Waiting/.test(record.reason)
            ? `Expired: ${this.label(record)} was never reachable (${Math.round(this.ttlMs / 60000)} minutes). Nothing was delivered.`
            : `Expired: nothing moved for ${Math.round(this.ttlMs / 60000)} minutes. Nothing was delivered.`
          record.updatedAt = now
          await this.save(record)
          this.deps.log?.('file transfer expired', { id: record.id, name: record.name, reason: record.reason })
          continue
        }
        ready.push(record)
      }
      const limit = Math.max(1, this.deps.concurrency ?? 2)
      const queue = ready.filter((record) => !this.active.has(record.id))
      await Promise.all(queue.slice(0, limit).map((record) => this.drive(record).catch((error: unknown) => {
        this.deps.log?.('file transfer failed', { id: record.id, error: error instanceof Error ? error.message : String(error) })
      })))
    } finally {
      this.running = false
    }
  }

  private label(record: TransferRecord): string {
    const link = this.deps.link()
    const target = record.direction === 'push' ? record.to : record.from
    return link?.name?.(target) ?? 'The other device'
  }

  private async drive(record: TransferRecord): Promise<void> {
    this.active.add(record.id)
    try {
      if (record.direction === 'push') await this.send(record)
      else await this.fetch(record)
    } finally {
      this.active.delete(record.id)
    }
  }

  private link(): TransferLink {
    const link = this.deps.link()
    if (link === null) throw new Error('Devices is off')
    return link
  }

  /** A record that moved: its own clock restarts, so only a stalled one expires. */
  private async moved(record: TransferRecord): Promise<void> {
    record.updatedAt = this.now()
    record.expiresAt = record.updatedAt + this.ttlMs
    await this.save(record)
  }

  private async backoff(attempts: number): Promise<void> {
    const wait = Math.min(this.retryMaxMs, this.retryBaseMs * Math.max(1, attempts))
    await this.sleep(wait)
  }

  /** Push: read chunk `nextIndex`, hand it over, carry on from what the receiver says it holds. */
  private async send(record: TransferRecord): Promise<void> {
    const link = this.link()
    if (!link.can(record.to)) {
      record.status = 'queued'
      record.reason = `Waiting for ${this.label(record)} to come online.`
      await this.save(record)
      return
    }
    record.status = 'active'
    if (/^(Waiting|Link interrupted|The link)/.test(record.reason)) record.reason = ''
    await this.save(record)
    const handle = await open(record.source, 'r')
    try {
      // nextIndex === total means every chunk was acknowledged but the final answer was lost: the last chunk is sent
      // again (the receiver stores an index once and answers 'received' without a second copy), so a delivery is
      // never stuck one answer short.
      while (record.nextIndex < record.total || record.status === 'active') {
        if (record.nextIndex >= record.total) break
        if (!link.can(record.to)) {
          record.status = 'queued'
          record.reason = `Waiting for ${this.label(record)} to come back online; it carries on from ${Math.floor(record.bytes / 1024)} KB.`
          await this.save(record)
          return
        }
        const index = record.nextIndex
        const length = Math.min(record.chunkSize, Math.max(0, record.size - index * record.chunkSize))
        const buffer = Buffer.alloc(length)
        const read = await handle.read(buffer, 0, length, index * record.chunkSize)
        if (read.bytesRead !== length) {
          record.status = 'failed'
          record.reason = 'The file changed while it was being sent.'
          await this.save(record)
          return
        }
        const chunk: TransferChunk = {
          transferId: record.id,
          index,
          dataBase64: buffer.toString('base64'),
          ...(index === 0 ? { name: record.name, size: record.size, sha256: record.sha256, total: record.total } : {}),
        }
        let reply: TransferReply
        try {
          reply = normalize(await link.call(record.to, 'receive_file', { ...chunk }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/hash mismatch/i.test(message)) {
            record.status = 'failed'
            record.reason = 'The receiver reported a hash mismatch: the bytes did not survive the link.'
            await this.save(record)
            return
          }
          record.attempts += 1
          record.status = 'queued'
          record.reason = `Link interrupted at ${Math.floor(record.bytes / 1024)} KB (${message}); it carries on by itself.`
          await this.save(record)
          // A chunk that fails is retried; a link that stays down leaves the record queued for the next tick, never
          // failed and never expired while it is only waiting.
          if (record.attempts >= RETRY_GIVE_UP || !link.can(record.to)) return
          await this.backoff(record.attempts)
          record.status = 'active'
          continue
        }
        record.attempts = 0
        if (reply.status === 'hash_mismatch') {
          record.status = 'failed'
          record.reason = 'The receiver reported a hash mismatch: the bytes did not survive the link.'
          await this.save(record)
          return
        }
        if (reply.status === 'received') {
          if (reply.bytes !== record.size) {
            record.status = 'failed'
            record.reason = `The receiver reported ${reply.bytes} of ${record.size} bytes.`
            await this.save(record)
            return
          }
          record.nextIndex = record.total
          record.bytes = record.size
          record.status = 'delivered'
          record.reason = ''
          record.savedTo = reply.path
          await this.moved(record)
          this.deps.log?.('file transfer delivered', { id: record.id, name: record.name, to: record.to, savedTo: reply.path })
          return
        }
        if (!Number.isInteger(reply.nextIndex) || reply.nextIndex > record.total) {
          record.status = 'failed'
          record.reason = 'The receiver reported impossible progress (' + String(reply.nextIndex) + ').'
          await this.save(record)
          return
        }
        if (reply.nextIndex <= index) {
          // The receiver did not take that chunk (it already holds that point, or refused it). Say so rather than
          // counting progress that did not happen: two tries, then a reason a person can act on.
          record.attempts += 1
          if (record.attempts < 3) {
            record.status = 'active'
            await this.save(record)
            await this.backoff(record.attempts)
            continue
          }
          record.status = 'failed'
          record.reason = `The other device did not take chunk ${index} (it holds up to chunk ${reply.nextIndex}).`
          await this.save(record)
          return
        }
        record.nextIndex = reply.nextIndex
        record.bytes = reply.bytes
        record.status = 'active'
        await this.moved(record)
      }
      // Every chunk acknowledged but no 'received' yet (an answer lost on the way back): send the last chunk once
      // more, which the receiver answers from what it already has.
      const last = record.total - 1
      const length = Math.min(record.chunkSize, Math.max(1, record.size - last * record.chunkSize))
      const buffer = Buffer.alloc(length)
      const read = await handle.read(buffer, 0, length, last * record.chunkSize)
      const chunk: TransferChunk = { transferId: record.id, index: last, dataBase64: buffer.subarray(0, read.bytesRead).toString('base64') }
      const reply = normalize(await link.call(record.to, 'receive_file', { ...chunk }))
      if (reply.status === 'received' && reply.bytes === record.size) {
        record.bytes = record.size
        record.status = 'delivered'
        record.reason = ''
        record.savedTo = reply.path
        await this.moved(record)
        this.deps.log?.('file transfer delivered', { id: record.id, name: record.name, to: record.to, savedTo: reply.path })
        return
      }
      record.status = 'failed'
      record.reason = 'Every chunk is at the other end but it did not confirm the file.'
      await this.save(record)
    } finally {
      await handle.close()
    }
  }

  /** One chunk of a peer's file, as the peer answers it. */
  private async ask(link: TransferLink, record: TransferRecord, index: number): Promise<{ status: 'chunk'; index: number; dataBase64: string; name: string; size: number; sha256: string; total: number } | { status: 'end'; size: number; sha256: string; total: number }> {
    let reply = await link.call(record.from, 'transfer_serve', { path: record.remotePath, transferId: record.id, index })
    for (let depth = 0; depth < 3; depth++) {
      if (typeof reply === 'string' && reply.trim().startsWith('{')) {
        reply = JSON.parse(reply) as unknown
        continue
      }
      if (typeof reply === 'object' && reply !== null) {
        const wrapped = reply as Record<string, unknown>
        if (wrapped['status'] !== undefined) break
        const inner = wrapped['value'] ?? wrapped['text'] ?? wrapped['result']
        if (inner !== undefined) {
          reply = inner
          continue
        }
      }
      break
    }
    if (typeof reply !== 'object' || reply === null) throw new Error('The other device gave no answer')
    const value = reply as Record<string, unknown>
    if (value['status'] === 'chunk' && typeof value['dataBase64'] === 'string' && typeof value['index'] === 'number') {
      return {
        status: 'chunk',
        index: value['index'],
        dataBase64: value['dataBase64'],
        name: typeof value['name'] === 'string' ? value['name'] : record.name,
        size: typeof value['size'] === 'number' ? value['size'] : record.size,
        sha256: typeof value['sha256'] === 'string' ? value['sha256'] : record.sha256,
        total: typeof value['total'] === 'number' ? value['total'] : record.total,
      }
    }
    if (value['status'] === 'end') {
      return { status: 'end', size: typeof value['size'] === 'number' ? value['size'] : record.size, sha256: typeof value['sha256'] === 'string' ? value['sha256'] : record.sha256, total: typeof value['total'] === 'number' ? value['total'] : record.total }
    }
    if (typeof value['error'] === 'string') throw new Error(value['error'])
    throw new Error('The other device answered ' + String(value['status']))
  }

  /** Pull: ask for chunk `nextIndex`, keep it, and carry on from what is already on disk after any interruption. */
  private async fetch(record: TransferRecord): Promise<void> {
    const link = this.link()
    if (!link.can(record.from)) {
      record.status = 'queued'
      record.reason = `Waiting for ${this.label(record)} to come online.`
      await this.save(record)
      return
    }
    record.status = 'active'
    if (/^(Waiting|Link interrupted|The link)/.test(record.reason)) record.reason = ''
    await this.save(record)
    const held = await this.inbox.meta(record.id)
    if (held !== null) {
      record.total = held.total
      record.size = held.size
      record.sha256 = held.sha256
      record.name = held.name
      record.nextIndex = await this.inbox.nextIndex(record.id, held.total)
      record.bytes = held.bytes ?? 0
      await this.save(record)
    }
    for (;;) {
      if (!link.can(record.from)) {
        record.status = 'queued'
        record.reason = `Waiting for ${this.label(record)} to come back online; it carries on from ${Math.floor(record.bytes / 1024)} KB.`
        await this.save(record)
        return
      }
      let served: Awaited<ReturnType<TransferEngine['ask']>>
      try {
        served = await this.ask(link, record, record.nextIndex)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        record.attempts += 1
        record.status = 'queued'
        record.reason = `Link interrupted at ${Math.floor(record.bytes / 1024)} KB (${message}); it carries on by itself.`
        await this.save(record)
        if (record.attempts >= RETRY_GIVE_UP || !link.can(record.from)) return
        await this.backoff(record.attempts)
        record.status = 'active'
        continue
      }
      record.attempts = 0
      if (record.total === 0) {
        record.size = served.size
        record.sha256 = served.sha256
        record.total = served.total
        if (served.status === 'chunk' && served.name !== '') record.name = served.name
        await this.save(record)
      }
      if (served.status === 'end') {
        await this.finish(record)
        return
      }
      const chunk: TransferChunk = {
        transferId: record.id,
        index: served.index,
        dataBase64: served.dataBase64,
        ...(served.index === 0 ? { name: served.name, size: served.size, sha256: served.sha256, total: served.total } : {}),
      }
      let reply: TransferReply
      try {
        reply = await this.inbox.receive(chunk)
      } catch (error) {
        record.status = 'failed'
        record.reason = 'That chunk could not be kept here (' + (error instanceof Error ? error.message : String(error)) + ').'
        await this.save(record)
        return
      }
      if (reply.status === 'hash_mismatch') {
        record.status = 'failed'
        record.reason = 'The file changed on the other device while it was being pulled, or the bytes did not survive the link.'
        await this.save(record)
        return
      }
      if (reply.status === 'received') {
        await this.finish(record)
        return
      }
      record.nextIndex = reply.nextIndex
      record.bytes = reply.bytes
      record.status = 'active'
      await this.moved(record)
    }
  }

  /** The last step of a pull: the parts become one file where the caller wanted it. */
  private async finish(record: TransferRecord): Promise<void> {
    const held = await this.inbox.meta(record.id)
    if (held === null) {
      record.status = 'failed'
      record.reason = 'The other device says the file is here, but no part of it was kept.'
      await this.save(record)
      return
    }
    await mkdir(join(record.targetPath, '..'), { recursive: true, mode: 0o700 })
    const saved = await this.inbox.assemble(record.id, record.targetPath, held)
    await this.inbox.markSaved(record.id, held, saved)
    record.size = held.size
    record.sha256 = held.sha256
    record.total = held.total
    record.name = held.name
    record.bytes = held.size
    record.nextIndex = held.total
    record.status = 'delivered'
    record.reason = ''
    record.savedTo = saved
    await this.moved(record)
    this.deps.log?.('file pull delivered', { id: record.id, name: held.name, savedTo: saved })
  }
}

/** One line a person reads for a record: what it is, how far it got, and why it stopped when it did. */
export function describeTransfer(record: TransferRecord): string {
  const size = Number.isFinite(record.size) ? record.size : 0
  const chunkSize = Number.isFinite(record.chunkSize) ? record.chunkSize : TRANSFER_CHUNK_SIZE
  const bytes = Number.isFinite(record.bytes) && record.bytes > 0 ? record.bytes : Math.min(size, Math.max(0, (record.nextIndex ?? 0)) * chunkSize)
  const percent = size > 0 ? Math.min(100, Math.floor((bytes * 100) / size)) : 0
  const moving = record.status === 'active' || String(record.status) === 'sending' ? (percent >= 100 ? ' 100%, confirming' : ` ${percent}%`) : ''
  const kind = record.direction === 'pull' ? 'from' : 'to'
  const who = record.direction === 'pull' ? record.from : record.to
  return `${record.name} ${kind} ${who}: ${String(record.status)}${moving}${record.reason === '' || record.reason === undefined ? '' : ` (${record.reason})`}`
}
