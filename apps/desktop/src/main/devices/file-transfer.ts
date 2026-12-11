/**
 * The on-disk halves of the ONE file transfer (devices/transfer-engine.ts): what a receiver keeps while chunks
 * arrive, and what a sender reads out of a local file to answer a pull. Both are plain directories of numbered parts
 * plus one small JSON, so a chunk that arrives twice is stored once (idempotent by transfer id and index) and a
 * transfer interrupted by a reconnect or a restart carries on from the next missing index.
 *
 * Nothing here talks to a device: the engine moves the chunks over the device link's own request/reply.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** 256 KiB: small enough that a lost chunk costs a fraction of a second, large enough that 200 MB is 800 round trips. */
export const TRANSFER_CHUNK_SIZE = 256 * 1024
/** A phone's own receiver refuses anything above 1 MiB, so a chunk frame never goes past that whatever we pick. */
export const TRANSFER_MAX_CHUNK = 1024 * 1024

export interface TransferChunk {
  transferId: string
  index: number
  dataBase64: string
  /** On index 0 only: what the whole file is. */
  name?: string
  size?: number
  sha256?: string
  total?: number
}

export type TransferReply =
  | { status: 'partial'; nextIndex: number; bytes: number }
  | { status: 'received'; bytes: number; path: string; name?: string; sha256?: string }
  | { status: 'hash_mismatch' }

export function isTransferId(id: string): boolean {
  return /^[0-9a-f-]{36}$/.test(id)
}

export function chunkCount(size: number, chunkSize: number = TRANSFER_CHUNK_SIZE): number {
  return Math.max(1, Math.ceil(size / chunkSize))
}

/** The sha256 of a whole file, read once. */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part as Buffer)
  return hash.digest('hex')
}

async function writeOnce(path: string, bytes: Buffer): Promise<void> {
  const temp = path + '.' + randomUUID() + '.tmp'
  await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
  try {
    try {
      await link(temp, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // The same chunk again (its answer was lost on the way back): it must be byte-identical, never a second copy.
      if (!(await readFile(path)).equals(bytes)) throw new Error('Chunk differs from previous upload')
    }
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

export interface InboxMeta {
  name: string
  size: number
  sha256: string
  total: number
  /** Where the finished file was put, once it is. */
  saved?: string
  /** Bytes the receiver holds now (chunks present), so progress can be reported to both ends. */
  bytes?: number
}

/** What a receiving device keeps for one transfer: <id>/meta.json and <id>/<index> parts. */
export class TransferInbox {
  constructor(private readonly directory: string) {}

  private dir(id: string): string {
    if (!isTransferId(id)) throw new Error('Invalid transfer id')
    return join(this.directory, id)
  }

  async meta(id: string): Promise<InboxMeta | null> {
    try {
      return JSON.parse(await readFile(join(this.dir(id), 'meta.json'), 'utf8')) as InboxMeta
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async saveMeta(id: string, meta: InboxMeta): Promise<void> {
    const path = join(this.dir(id), 'meta.json')
    const temp = path + '.' + randomUUID() + '.tmp'
    await writeFile(temp, JSON.stringify(meta), { mode: 0o600 })
    await rename(temp, path)
  }

  /** Index of the first chunk this receiver is missing (what the sender resumes from). */
  async nextIndex(id: string, total: number): Promise<number> {
    for (let index = 0; index < total; index++) {
      try {
        await stat(join(this.dir(id), String(index)))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return index
      }
    }
    return total
  }

  /**
   * Keep one chunk. Idempotent: the same index twice is stored once, and a chunk arriving after the file was finished
   * answers 'received' again (a lost acknowledgement must not start a second transfer). The file is checked against
   * its sha256 before it counts as received.
   */
  async receive(chunk: TransferChunk): Promise<TransferReply> {
    if (!isTransferId(chunk.transferId) || !Number.isSafeInteger(chunk.index) || chunk.index < 0) throw new Error('Invalid transfer chunk')
    const dir = this.dir(chunk.transferId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    let meta = await this.meta(chunk.transferId)
    if (meta === null) {
      const first = chunk.index === 0 && typeof chunk.name === 'string' && Number.isSafeInteger(chunk.size) && (chunk.size ?? -1) >= 0 && typeof chunk.sha256 === 'string' && /^[a-f0-9]{64}$/.test(chunk.sha256) && Number.isSafeInteger(chunk.total) && (chunk.total ?? 0) >= 1
      if (!first) throw new Error('Missing or invalid transfer metadata')
      meta = { name: basename(chunk.name as string), size: chunk.size as number, sha256: chunk.sha256 as string, total: chunk.total as number, bytes: 0 }
      await this.saveMeta(chunk.transferId, meta)
    }
    if (meta.saved !== undefined) return { status: 'received', bytes: meta.size, path: meta.saved, name: meta.name, sha256: meta.sha256 }
    if (chunk.index >= meta.total) throw new Error('Invalid chunk index')
    const bytes = Buffer.from(chunk.dataBase64, 'base64')
    if (bytes.length > TRANSFER_MAX_CHUNK) throw new Error('Chunk is too large')
    const before = await this.nextIndex(chunk.transferId, meta.total)
    await writeOnce(join(dir, String(chunk.index)), bytes)
    const next = await this.nextIndex(chunk.transferId, meta.total)
    if (next < meta.total) {
      if (next !== before) meta.bytes = await this.heldBytes(chunk.transferId, next)
      await this.saveMeta(chunk.transferId, meta)
      return { status: 'partial', nextIndex: next, bytes: meta.bytes ?? 0 }
    }
    const hash = createHash('sha256')
    let size = 0
    for (let index = 0; index < meta.total; index++) {
      const part = await readFile(join(dir, String(index)))
      size += part.length
      hash.update(part)
    }
    if (size !== meta.size || hash.digest('hex') !== meta.sha256) {
      // Corrupt on the wire or on disk: the parts go, and the sender is told plainly rather than resending forever.
      await this.discard(chunk.transferId)
      return { status: 'hash_mismatch' }
    }
    meta.bytes = size
    await this.saveMeta(chunk.transferId, meta)
    return { status: 'received', bytes: size, path: dir, name: meta.name, sha256: meta.sha256 }
  }

  /** Bytes held across the chunks 0..next-1 (progress to both ends, without reading the whole file again). */
  private async heldBytes(id: string, next: number): Promise<number> {
    let bytes = 0
    for (let index = 0; index < next; index++) {
      try {
        bytes += (await stat(join(this.dir(id), String(index)))).size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return bytes
  }

  /**
   * Keep a chunk and, on the one that finishes the file, put it where the receiver wants it. A repeated last chunk
   * answers with the same place, never a second copy. `save` gets the file's name and the folder of parts and returns
   * the final path.
   */
  async accept(chunk: TransferChunk, save: (name: string, meta: InboxMeta, parts: string) => Promise<string>): Promise<TransferReply> {
    const result = await this.receive(chunk)
    if (result.status !== 'received') return result
    const meta = await this.meta(chunk.transferId)
    if (meta === null) return result
    if (meta.saved !== undefined) return { status: 'received', bytes: meta.size, path: meta.saved, name: meta.name, sha256: meta.sha256 }
    const target = await save(meta.name, meta, this.dir(chunk.transferId))
    await this.assemble(chunk.transferId, target, meta)
    await this.markSaved(chunk.transferId, { ...meta, saved: target }, target)
    return { status: 'received', bytes: meta.size, path: target, name: meta.name, sha256: meta.sha256 }
  }

  /** Join the parts into one file at `path` (the receiver's own delivery step) and forget the parts. */
  async assemble(id: string, path: string, meta: InboxMeta): Promise<string> {
    const out = await open(path, 'w', 0o600)
    try {
      for (let index = 0; index < meta.total; index++) {
        const part = await readFile(join(this.dir(id), String(index)))
        let written = 0
        while (written < part.length) {
          const result = await out.write(part, written, part.length - written)
          written += result.bytesWritten
        }
      }
    } finally {
      await out.close()
    }
    await this.discard(id)
    return path
  }

  /** The finished file's real place, recorded so a repeated last chunk answers 'received' with the same path. */
  async markSaved(id: string, meta: InboxMeta, saved: string): Promise<void> {
    await mkdir(this.dir(id), { recursive: true, mode: 0o700 })
    await this.saveMeta(id, { ...meta, saved })
  }

  async discard(id: string): Promise<void> {
    const dir = this.dir(id)
    for (let index = 0; ; index++) {
      try {
        await unlink(join(dir, String(index)))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
        throw error
      }
    }
    await unlink(join(dir, 'meta.json')).catch(() => undefined)
  }
}

interface SourceMeta {
  path: string
  size: number
  mtimeMs: number
  sha256: string
  total: number
}

/**
 * The other half of a pull: a local file answering "chunk i" over the link. Stateless (nothing to resume on the
 * sender side), and it keeps the file's size and sha256 per path+mtime, so a 200 MB file is hashed once, not once per
 * request.
 */
export class TransferSource {
  private readonly known = new Map<string, SourceMeta>()
  constructor(private readonly chunkSize: number = TRANSFER_CHUNK_SIZE) {}

  async info(path: string): Promise<SourceMeta> {
    const info = await stat(path)
    if (!info.isFile()) throw new Error('That file is not on this computer.')
    const seen = this.known.get(path)
    if (seen !== undefined && seen.size === info.size && seen.mtimeMs === info.mtimeMs) return seen
    const sha256 = await sha256OfFile(path)
    const meta: SourceMeta = { path, size: info.size, mtimeMs: info.mtimeMs, sha256, total: chunkCount(info.size, this.chunkSize) }
    this.known.set(path, meta)
    return meta
  }

  /**
   * One chunk, as the puller asks for it. Index 0 carries what the whole file is, so a puller needs no prior call.
   * `end` means the puller already has the whole file.
   */
  async read(path: string, index: number): Promise<{ status: 'chunk'; index: number; dataBase64: string; name: string; size: number; sha256: string; total: number } | { status: 'end'; size: number; sha256: string; total: number }> {
    const meta = await this.info(path)
    if (index >= meta.total) return { status: 'end', size: meta.size, sha256: meta.sha256, total: meta.total }
    const length = Math.min(this.chunkSize, Math.max(0, meta.size - index * this.chunkSize))
    const buffer = Buffer.alloc(length)
    const file = await open(path, 'r')
    try {
      const read = await file.read(buffer, 0, length, index * this.chunkSize)
      if (read.bytesRead !== length) throw new Error('The file changed while it was being sent')
    } finally {
      await file.close()
    }
    return { status: 'chunk', index, dataBase64: buffer.toString('base64'), name: basename(path), size: meta.size, sha256: meta.sha256, total: meta.total }
  }
}
