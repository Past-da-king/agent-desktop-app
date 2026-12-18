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

/** The largest file an older peer can take in one piece: its file_receive tool's own 16 MB limit (11 Dec 2026). */
export const LEGACY_MAX_BYTES = 16 * 1024 * 1024
/** How many chunks of one file are on the wire at once. */
export const TRANSFER_WINDOW = 8
/** The biggest chunk a 0.2.185 or newer receiver takes; an older one answers "too large" and the push narrows. */
export const WIDE_CHUNK_SIZE = 1024 * 1024
/** The narrow chunk every version takes. */
export const NARROW_CHUNK_SIZE = 256 * 1024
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
  /** A push that stepped down to the narrow chunk size after an older receiver refused a wide one. */
  narrowed?: boolean
}

/** What the engine needs from a link: can that device be reached now, and one request/reply to it. */
export interface TransferLink {
  can(target: string): boolean
  call(target: string, tool: string, args: Record<string, unknown>): Promise<unknown>
  /** A device's name, for the reason lines. */
  name?(target: string): string
  /** The tools that device says it offers right now, or null when this node does not know (a peer it has not asked). */
  tools?(target: string): string[] | null
  /** The app version that device reported (its hello), for a reason a person can act on. */
  versionOf?(target: string): string | null
  /** True when the device is connected to THIS node (a wave of eight then costs one link); false when it is reached
   *  through another node, where every chunk is its own HTTP request and eight at once hang the hop up. */
  direct?(target: string): boolean
}

export interface TransferEngineDeps {
  /** Where records and incoming chunks live (its own folder per node). */
  directory: string
  selfId: () => string
  link: () => TransferLink | null
  now?: () => number
  log?: (line: string, detail?: Record<string, unknown>) => void
  onProgress?: (record: TransferRecord) => void
  /** A chunk's size for a new push (default 1 MiB; a receiver older than 0.2.185 narrows it to 256 KiB once). */
  chunkSize?: number
  ttlMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  /** Tests shorten the pause between retries. */
  sleep?: (ms: number) => Promise<void>
  /** How many records one tick drives at once. */
  concurrency?: number
  /**
   * How many chunks of ONE file travel at once (11 Dec 2026). A phone answers a chunk in about three seconds on a
   * relayed link, so one-at-a-time meant 200 chunks took 13 minutes for 52 MB; eight in flight make the same file
   * arrive in tens of seconds. The receiver stores each index once, so this costs no correctness.
   */
  window?: number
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
    return {
      status: 'received',
      bytes: value['bytes'],
      path: typeof value['path'] === 'string' ? value['path'] : '',
      ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}),
      ...(typeof value['sha256'] === 'string' ? { sha256: value['sha256'] } : {}),
    }
  }
  if (status === 'hash_mismatch') return { status: 'hash_mismatch' }
  if (typeof value['error'] === 'string') throw new Error(value['error'])
  throw new Error('The other device answered ' + String(status))
}


/**
 * Why a receiver's "received" is not a delivery, or null when the file really is at the other end. The first case is
 * the incident of 11 Dec 2026: a mixed-version pair wrote a 0-byte file and the sender reported it delivered.
 */
export function receiptProblem(record: { size: number; sha256: string }, reply: { bytes: number; path: string; sha256?: string }): string | null {
  if (record.size > 0 && reply.bytes <= 0) return `The other device reported a 0-byte file for a ${record.size} byte source. Nothing was delivered.`
  if (reply.bytes !== record.size) return `The receiver reported ${reply.bytes} of ${record.size} bytes.`
  if (record.size > 0 && reply.sha256 !== undefined && reply.sha256 !== record.sha256) return "The receiver's copy has a different sha256 from the file that was sent."
  if (reply.path.trim() === '') return 'The receiver did not say where the file is, so this does not count as delivered.'
  return null
}

/** The words a device (or the node carrying the call) uses when it cannot take a chunk at all. */
export function isChunkRefusal(message: string): boolean {
  return /does not take files over the link|is not shared on this device|does not offer receive_file|not a transfer tool|only carries file transfer|does not take files from other devices/i.test(message)
}

/** An older device's answer to a whole file in one piece: where it put it and how many bytes it wrote. */
export function asLegacyReceipt(answer: unknown): { path: string; size: number } | null {
  let value = answer
  for (let depth = 0; depth < 3; depth++) {
    if (typeof value === 'string') {
      const text = value.trim()
      if (!text.startsWith('{')) return null
      try {
        value = JSON.parse(text) as unknown
      } catch {
        return null
      }
      continue
    }
    if (typeof value === 'object' && value !== null) {
      const wrapped = value as Record<string, unknown>
      if (wrapped['type'] === 'file' || typeof wrapped['path'] === 'string') break
      const inner = wrapped['value'] ?? wrapped['text'] ?? wrapped['result']
      if (inner === undefined) return null
      value = inner
      continue
    }
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const kept = value as Record<string, unknown>
  const path = typeof kept['path'] === 'string' ? kept['path'] : ''
  const size = typeof kept['size'] === 'number' ? kept['size'] : -1
  if (path === '' || size < 0) return null
  return { path, size }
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
  private readonly retryAfter = new Map<string, number>()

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
      // Wide chunks where the receiver takes them (a phone already does); a receiver older than 0.2.185 refuses one
      // with "too large" and the push narrows to 256 KiB once, so no version table is needed here.
      chunkSize: this.deps.chunkSize ?? WIDE_CHUNK_SIZE,
      total: chunkCount(info.size, this.deps.chunkSize ?? WIDE_CHUNK_SIZE),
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
        if (record.status === 'delivered' || record.status === 'failed' || record.status === 'expired') {
          this.retryAfter.delete(record.id)
          continue
        }
        // Progressing is proved by an update: a 200 MB file on a slow link keeps moving and never expires.
        if (now - record.updatedAt >= this.ttlMs) {
          this.retryAfter.delete(record.id)
          record.status = 'expired'
          record.reason = /^Waiting/.test(record.reason)
            ? `Expired: ${this.label(record)} was never reachable (${Math.round(this.ttlMs / 60000)} minutes). Nothing was delivered.`
            : `Expired: nothing moved for ${Math.round(this.ttlMs / 60000)} minutes. Nothing was delivered.`
          record.updatedAt = now
          await this.save(record)
          this.deps.log?.('file transfer expired', { id: record.id, name: record.name, reason: record.reason })
          continue
        }
        if (now >= (this.retryAfter.get(record.id) ?? 0)) ready.push(record)
      }
      const limit = Math.max(1, this.deps.concurrency ?? 2)
      const queue = ready.filter((record) => !this.active.has(record.id))
      await Promise.all(queue.slice(0, limit).map(async (record) => {
        try {
          await this.drive(record)
          this.retryAfter.delete(record.id)
        } catch (error) {
          this.retryAfter.set(record.id, this.now() + 30_000)
          this.deps.log?.('file transfer failed', { id: record.id, error: error instanceof Error ? error.message : String(error) })
        }
      }))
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

  /** What a device says it can do, or null when this node has not been told (it never guesses "old"). */
  private peerTools(link: TransferLink, target: string): string[] | null {
    try {
      return link.tools?.(target) ?? null
    } catch {
      return null
    }
  }

  /** "version 0.2.183", or a plain phrase when the device never said. */
  private versionWord(link: TransferLink, target: string): string {
    let version: string | null = null
    try {
      version = link.versionOf?.(target) ?? null
    } catch {
      version = null
    }
    return version === null || version === '' ? 'an older version of the Agent' : 'version ' + version
  }

  private cannotTakeChunks(link: TransferLink, target: string): boolean {
    // An explicit capability wins over a marketing version (iOS reports 0.2.0).
    // If the catalogue has not arrived yet, the version still identifies old desktop peers.
    if (link.tools?.(target)?.includes('receive_file')) return false
    let version = ''
    try {
      version = link.versionOf?.(target) ?? ''
    } catch {
      version = ''
    }
    if (!/^0\.2\.\d+/.test(version)) return false
    return Number(version.split('.')[2]) < 184
  }

  /**
   * A file to a device that predates the chunk engine (0.2.183 and older): its file_receive takes the whole file in one
   * piece, up to 16 MB, into its own received files. Anything bigger is refused with a reason naming the gap, never
   * queued for ever and never left there as an empty file (11 Dec 2026: a helper's send_file left a 0-byte file on his
   * PC and the person was told it was delivered).
   */
  private async sendLegacy(record: TransferRecord, link: TransferLink): Promise<void> {
    const who = this.label(record)
    if (!link.can(record.to)) {
      record.status = 'queued'
      record.reason = `Waiting for ${who} to come online.`
      await this.save(record)
      return
    }
    record.status = 'active'
    record.reason = ''
    await this.save(record)
    if (record.size > LEGACY_MAX_BYTES) {
      record.status = 'failed'
      record.reason = `${who} runs ${this.versionWord(link, record.to)}, which takes a file only up to 16 MB in one piece, and this one is ${(record.size / 1048576).toFixed(1)} MB. Install 0.2.184 or newer on it and send again, or send a smaller file. Nothing was delivered.`
      await this.save(record)
      return
    }
    let answer: unknown
    try {
      answer = await link.call(record.to, 'file_receive', { name: record.name, data: (await readFile(record.source)).toString('base64'), size: record.size })
    } catch (error) {
      record.status = 'failed'
      record.reason = `${who} could not take the file: ${error instanceof Error ? error.message : String(error)}`
      await this.save(record)
      return
    }
    const kept = asLegacyReceipt(answer)
    if (kept === null) {
      record.status = 'failed'
      record.reason = `${who} answered without saying where the file went, so this does not count as delivered.`
      await this.save(record)
      return
    }
    if (kept.size !== record.size) {
      record.status = 'failed'
      record.reason = `${who} wrote ${kept.size} of ${record.size} bytes (${kept.path}). The file there is not usable, so nothing is reported as delivered.`
      await this.save(record)
      return
    }
    record.status = 'delivered'
    record.reason = ''
    record.bytes = record.size
    record.nextIndex = record.total
    record.savedTo = kept.path
    await this.moved(record)
    this.deps.log?.('file transfer delivered the one-piece way', { id: record.id, name: record.name, to: record.to, savedTo: kept.path })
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
    // An older peer (before 0.2.184) has no receive_file: it can only take a whole file in one piece, up to 16 MB.
    // Asking such a device for a chunk used to leave the file queued for ever, or end as a 0-byte file there.
    if (this.cannotTakeChunks(link, record.to)) {
      await this.sendLegacy(record, link)
      return
    }
    const handle = await open(record.source, 'r')
    try {
      // Several chunks in flight at once: a phone answers one in about three seconds on a relayed link, so one at a
      // time was 13 minutes for 52 MB. The receiver keeps each index once, so a wave costs no correctness.
      const window = Math.max(1, this.deps.window ?? TRANSFER_WINDOW)
      /** A receiver that takes its indices strictly drops a wave that overtook itself: carry on one chunk at a time. */
      let oneAtATime = false
      for (;;) {
        // A device this node holds directly takes a wave. One reached through another node is sent one chunk at a time:
        // that hop carries each chunk as its own request, reorders them and drops the socket when several arrive
        // together, and a receiver that takes its indices strictly then loses the wave (11 Dec 2026, the APK to the
        // phone). Its own answers are what makes the file go at all, so they are never guessed.
        // Three at a time across a relay hop: a receiver that keeps every index whatever order it arrives in (0.15.120
        // on the phone, 0.2.185 on a computer) takes them, and three do not hang the hop up the way eight did.
        const hop = link.direct?.(record.to) === false ? Math.min(3, window) : window
        const width = oneAtATime ? 1 : hop
        let failure = ''
        /** A failure a person must see: no retry will fix it (a wrong size, a hash, impossible progress). */
        let fatal = ''
        let received = false
        let sent = record.nextIndex
        const index = (): number => record.nextIndex
        const readChunk = async (at: number): Promise<TransferChunk | null> => {
          const length = Math.min(record.chunkSize, Math.max(0, record.size - at * record.chunkSize))
          const buffer = Buffer.alloc(length)
          const read = await handle.read(buffer, 0, length, at * record.chunkSize)
          if (read.bytesRead !== length) return null
          return {
            transferId: record.id,
            index: at,
            dataBase64: buffer.toString('base64'),
            ...(at === 0 ? { name: record.name, size: record.size, sha256: record.sha256, total: record.total } : {}),
          }
        }
        let top = index()
        const one = async (at: number): Promise<void> => {
          const chunk = await readChunk(at)
          if (chunk === null) {
            fatal = 'The file changed while it was being sent.'
            return
          }
          let reply: TransferReply
          try {
            reply = normalize(await link.call(record.to, 'receive_file', { ...chunk }))
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error)
            return
          }
          if (reply.status === 'hash_mismatch') {
            fatal = 'The receiver reported a hash mismatch: the bytes did not survive the link.'
            return
          }
          if (reply.status === 'received') {
            const wrong = receiptProblem(record, reply)
            if (wrong !== null) {
              fatal = wrong
              return
            }
            received = true
            record.savedTo = reply.path
            record.bytes = record.size
            return
          }
          if (!Number.isInteger(reply.nextIndex) || reply.nextIndex > record.total) {
            fatal = 'The receiver reported impossible progress (' + String(reply.nextIndex) + ').'
            return
          }
          // The receiver's nextIndex is its contiguous progress, so the highest answer is the truth even when the
          // waves come back out of order.
          if (reply.nextIndex > top) top = reply.nextIndex
        }
        // Index 0 carries the whole file's name, size, sha256 and count: a receiver cannot take any other index before
        // it, so it goes on its own and the waves follow (11 Dec 2026, the 50 MB relay test).
        if (record.nextIndex === 0 && sent === 0 && record.total > 1 && failure === '' && fatal === '' && !received) {
          sent = 1
          await one(0)
          if (fatal !== '' || failure !== '') {
            // handled below, by the failure path
          } else if (received) {
            record.nextIndex = record.total
            record.bytes = record.size
            record.status = 'delivered'
            record.reason = ''
            await this.moved(record)
            return
          } else {
            record.nextIndex = top
            record.bytes = Math.min(record.size, top * record.chunkSize)
            await this.moved(record)
          }
        }
        while (record.nextIndex < record.total && failure === '' && fatal === '' && !received) {
          const wave: Array<Promise<void>> = []
          for (let at = sent; at < record.total && at - record.nextIndex < width; at += 1) {
            sent = at + 1
            wave.push(one(at))
          }
          if (wave.length === 0) break
          const before = record.nextIndex
          await Promise.all(wave)
          if (received) {
            record.nextIndex = record.total
            record.bytes = record.size
            record.status = 'delivered'
            record.reason = ''
            await this.moved(record)
            this.deps.log?.('file transfer delivered', { id: record.id, name: record.name, to: record.to, savedTo: record.savedTo })
            return
          }
          if (fatal !== '' || failure !== '') break
          if (top <= before) {
            // A whole wave at the receiver and no progress: it takes its indices strictly (a phone does), so the chunks
            // that overtook each other were dropped. Carry on one at a time from where it says it is, which always
            // works, instead of failing a transfer that is only out of order.
            record.attempts += 1
            if (record.attempts <= 3) {
              sent = record.nextIndex
              oneAtATime = true
              continue
            }
            record.status = 'failed'
            record.reason = `The other device did not take chunks ${before} to ${sent - 1}, even one at a time.`
            await this.save(record)
            return
          }
          record.nextIndex = top
          record.bytes = Math.min(record.size, top * record.chunkSize)
          record.attempts = 0
          record.status = 'active'
          await this.moved(record)
        }
        if (received) return
        if (fatal !== '') {
          record.status = 'failed'
          record.reason = fatal
          await this.save(record)
          return
        }
        if (failure === '') break
        // It said it takes chunks but refuses them (an older build, or its files group switched off): fall back to
        // the one-piece path rather than retrying a call that cannot ever work.
        if (isChunkRefusal(failure) && record.nextIndex === 0) {
          await this.sendLegacy(record, link)
          return
        }
        // A receiver older than 0.2.185 caps a chunk at 256 KiB: narrow the whole transfer once, then carry on.
        if (record.narrowed !== true && record.nextIndex === 0 && /too large|invalid chunk|chunk size/i.test(failure)) {
          record.narrowed = true
          record.chunkSize = NARROW_CHUNK_SIZE
          record.total = chunkCount(record.size, NARROW_CHUNK_SIZE)
          record.nextIndex = 0
          record.bytes = 0
          record.attempts = 0
          await this.save(record)
          continue
        }
        record.attempts += 1
        record.status = 'queued'
        record.reason = `Link interrupted at ${Math.floor(record.bytes / 1024)} KB (${failure}); it carries on by itself.`
        await this.save(record)
        // A chunk that fails is retried; a link that stays down leaves the record queued for the next tick, never
        // failed and never expired while it is only waiting.
        if (record.attempts >= RETRY_GIVE_UP || !link.can(record.to)) return
        await this.backoff(record.attempts)
        record.status = 'active'
      }
      // Every chunk acknowledged but no 'received' yet (an answer lost on the way back): send the last chunk once
      // more, which the receiver answers from what it already has.
      const last = record.total - 1
      const length = Math.min(record.chunkSize, Math.max(1, record.size - last * record.chunkSize))
      const buffer = Buffer.alloc(length)
      const read = await handle.read(buffer, 0, length, last * record.chunkSize)
      const chunk: TransferChunk = { transferId: record.id, index: last, dataBase64: buffer.subarray(0, read.bytesRead).toString('base64') }
      const reply = normalize(await link.call(record.to, 'receive_file', { ...chunk }))
      const problem = reply.status === 'received' ? receiptProblem(record, reply) : null
      if (reply.status === 'received' && problem === null) {
        record.bytes = record.size
        record.status = 'delivered'
        record.reason = ''
        record.savedTo = reply.path
        await this.moved(record)
        this.deps.log?.('file transfer delivered', { id: record.id, name: record.name, to: record.to, savedTo: reply.path })
        return
      }
      record.status = 'failed'
      record.reason = problem ?? 'Every chunk is at the other end but it did not confirm the file.'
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
    if (this.peerTools(link, record.from)?.includes('transfer_serve') === false) {
      record.status = 'failed'
      record.reason = `${this.label(record)} runs ${this.versionWord(link, record.from)}, which cannot serve a file to another device. Install 0.2.184 or newer on it and pull again. Nothing was copied.`
      await this.save(record)
      return
    }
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
