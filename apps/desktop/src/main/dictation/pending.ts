/**
 * Instant send: a dictated message goes into the chat at once with its live caption, and the whole take is written down
 * in the background (19 Nov 2026, Ayanda: "never make him wait"). This is the durable half that lives on the computer
 * that owns the chat.
 *
 * - `accept` takes a take (recording id, chat, the live caption, the audio) and returns at once. The take is written to
 *   disk first (`<dir>/<id>.json` and `<dir>/<id>.pcm`), so closing the app right after Send loses nothing.
 * - One pass over the whole audio then replaces the caption (`replace`), and whoever reads the message for the agent
 *   calls `settled(id)` to wait for the clean text, at most the take's cap (30 s + 0.5 s per second said, 100 s at
 *   most). If the pass fails or the cap passes, `settled` answers with the caption and a note, and the take stays on
 *   disk as `failed` for `retry`.
 * - Idempotent by recording id: accepting the same id again, or resuming a finished take, never runs or replaces twice.
 * - `resume` (called at start) runs every take that was queued or running when the app closed.
 */
import { promises as fsp } from 'node:fs'
import { basename, join } from 'node:path'

import type { Attachment } from '@agent/core'
import { wavHeader, writeAtomic } from '../recordings/store'

import type { BatchResult } from './controller'
import { unusableTranscript } from './failure'

export type TakeState = 'uploading' | 'queued' | 'running' | 'done' | 'failed'

export interface TakeRecord {
  id: string
  chat: string | null
  /** The live caption that was sent with the message. */
  live: string
  state: TakeState
  /** Names and languages the device sending the take wants in the pass (merged with the computer's own). */
  names?: string[]
  languages?: string[]
  /** The clean text, once the pass finished. */
  text?: string
  /** How many bytes the sending device said the whole take is (0/absent: it did not say). */
  bytes?: number
  /** Set once the last piece arrived and the byte count was checked. */
  completeAt?: number
  /** The take's whole audio is also saved as a recording (so it can be written down again later). */
  audioKept?: boolean
  error?: string
  acceptedAt: number
}

/** What the agent gets for a take: the text to use and, when it is not the clean one, why. */
export interface Settled {
  id: string
  text: string
  clean: boolean
  note: string | null
}

export const FAILED_NOTE = 'dictated; clean transcript failed, this is the live caption'
const ID_PATTERN = /^[\w:-]{1,64}$/

/** How long the agent's turn may wait for a take of `bytes` of 16 kHz PCM16: 30 s + 0.5 s per second said, at most 100 s. */
export function holdCapMs(bytes: number): number {
  return Math.min(100_000, Math.round(30_000 + (bytes / 32_000) * 500))
}

/**
 * How long the whole-take pass itself may take: 60 s + one second per second of audio, at least two minutes and at most
 * a quarter of an hour. It is NOT the agent's turn's wait (holdCapMs): an 8 minute take was being cut off after 100 s
 * because the two shared one number, which is how a long note came back empty (11 Dec 2026).
 */
export function passLimitMs(bytes: number): number {
  return Math.max(120_000, Math.min(900_000, Math.round(60_000 + (bytes / 32_000) * 1_000)))
}

export interface PendingDeps {
  dir: string
  /** The one whole-audio pass (dictation `batch`: names spelled, languages told). */
  batch: (pcm: Buffer, signal: AbortSignal, extra: { names: string[]; languages: string[] }) => Promise<BatchResult>
  /** The message in the chat becomes the clean text, in place (keyed by the take's id). */
  replace: (take: TakeRecord, text: string) => Promise<void> | void
  log: (message: string, fields?: Record<string, string | number | boolean>) => void
  now?: () => number
  /** A Retry was accepted: the message is marked Refining again until the pass answers. */
  retrying?: (take: TakeRecord) => Promise<void> | void
  /** The pass of a Retry failed again: the message says Sent as heard again. */
  retryFailed?: (take: TakeRecord) => Promise<void> | void
  /**
   * The take's whole audio, kept like a recording so it can be written down again (11 Dec 2026). Called once, when the
   * take is complete and before the pass: yesterday his 8.5 minute note's audio was gone and nothing could redo it.
   */
  keepAudio?: (pcm: Buffer, take: TakeRecord) => Promise<string | null>
}

export class PendingTakes {
  private readonly deps: PendingDeps
  private readonly running = new Map<string, Promise<void>>()
  private readonly waiters = new Map<string, Array<(settled: Settled) => void>>()
  private readonly records = new Map<string, TakeRecord>()
  // Takes whose running pass is a Retry (their message was marked Refining again, so a new failure must say so).
  private readonly retried = new Set<string>()

  constructor(deps: PendingDeps) {
    this.deps = deps
  }

  /** Take a take; resolves once it is safely on disk. The pass runs in the background. */
  async accept(input: { id: string; chat: string | null; live: string; pcm: Buffer; names?: string[]; languages?: string[] }): Promise<{ accepted: boolean; duplicate: boolean; state: TakeState }> {
    if (!ID_PATTERN.test(input.id)) throw new Error('id must be a recording id')
    const have = (await this.load(input.id)) ?? null
    if (have !== null) {
      // The same take again: never a second pass, except a failed one, which the device's resend runs again.
      if (have.state === 'failed') {
        await fsp.writeFile(this.pcmFile(input.id), input.pcm)
        await this.retry(input.id)
        return { accepted: true, duplicate: true, state: 'queued' }
      }
      return { accepted: true, duplicate: true, state: have.state }
    }
    const record: TakeRecord = {
      id: input.id,
      chat: input.chat,
      live: input.live,
      state: 'queued',
      ...(input.names === undefined ? {} : { names: input.names.slice(0, 100) }),
      ...(input.languages === undefined ? {} : { languages: input.languages.slice(0, 6) }),
      acceptedAt: (this.deps.now ?? Date.now)(),
    }
    await fsp.mkdir(this.deps.dir, { recursive: true })
    await fsp.writeFile(this.pcmFile(input.id), input.pcm)
    await this.save(record)
    this.start(record.id)
    return { accepted: true, duplicate: false, state: 'queued' }
  }

  /**
   * A take that arrives in pieces (11 Dec 2026): open or reopen it and answer where to carry on from. Idempotent by
   * recording id, so a device that reconnected after a dropped link simply asks again and gets its own resume point.
   * The audio already on disk is never thrown away, and a take that is already written down is left alone.
   */
  async expect(input: { id: string; chat: string | null; live: string; bytes?: number; names?: string[]; languages?: string[] }): Promise<{ state: TakeState; duplicate: boolean; received: number; bytes?: number }> {
    if (!ID_PATTERN.test(input.id)) throw new Error('id must be a recording id')
    const have = await this.load(input.id)
    const received = (await this.size(input.id)) ?? 0
    if (have !== null) {
      if (have.state === 'done') return { state: 'done', duplicate: true, received, ...(have.bytes === undefined ? {} : { bytes: have.bytes }) }
      // A failed take that is sent again runs again (the same rule voice.takeAudio has always had).
      if (have.state === 'failed') {
        have.state = 'uploading'
        delete have.error
      }
      // The chat and the caption are the newest the device has, so a take that came back keeps its message.
      if (have.chat !== input.chat) have.chat = input.chat
      if (input.live !== '') have.live = input.live
      if (input.bytes !== undefined) have.bytes = input.bytes
      if (input.names !== undefined) have.names = input.names.slice(0, 100)
      if (input.languages !== undefined) have.languages = input.languages.slice(0, 6)
      await this.save(have)
      return { state: have.state, duplicate: true, received, ...(have.bytes === undefined ? {} : { bytes: have.bytes }) }
    }
    const record: TakeRecord = {
      id: input.id,
      chat: input.chat,
      live: input.live,
      state: 'uploading',
      ...(input.bytes === undefined ? {} : { bytes: input.bytes }),
      ...(input.names === undefined ? {} : { names: input.names.slice(0, 100) }),
      ...(input.languages === undefined ? {} : { languages: input.languages.slice(0, 6) }),
      acceptedAt: (this.deps.now ?? Date.now)(),
    }
    await fsp.mkdir(this.deps.dir, { recursive: true })
    await this.save(record)
    return { state: 'uploading', duplicate: false, received, ...(input.bytes === undefined ? {} : { bytes: input.bytes }) }
  }

  /**
   * One piece of a take, written at its own offset, so a piece sent twice is harmless and a piece that overlaps what is
   * already there fills the gap instead of doubling the audio. Answers the offset the device should carry on from; a
   * piece from before that offset is simply acknowledged (`duplicate`).
   */
  async append(id: string, offset: number, chunk: Buffer): Promise<{ received: number; duplicate: boolean }> {
    if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a byte count')
    const record = await this.load(id)
    if (record === null) throw new Error('That take was not started. Start it again.')
    if (record.state === 'done') return { received: (await this.size(id)) ?? 0, duplicate: true }
    await fsp.mkdir(this.deps.dir, { recursive: true })
    return this.serialised(id, async () => {
      const have = (await this.size(id)) ?? 0
      if (offset + chunk.length <= have) return { received: have, duplicate: true }
      if (offset > have) throw new Error(`The computer has ${have} bytes of this take. Carry on from there.`)
      if (offset === have) {
        await fsp.appendFile(this.pcmFile(id), chunk)
        return { received: have + chunk.length, duplicate: false }
      }
      // Overlaps what is here: write only the part beyond it, in place.
      const beyond = chunk.subarray(have - offset)
      const handle = await fsp.open(this.pcmFile(id), 'r+')
      try {
        await handle.write(beyond, 0, beyond.length, have)
      } finally {
        await handle.close()
      }
      return { received: have + beyond.length, duplicate: false }
    })
  }

  /**
   * The last piece has arrived: check the byte count against what the device said, then run the one pass. A take whose
   * bytes do not add up is not run; the answer says how many the computer holds so the device can send the rest.
   */
  async finish(id: string, bytes?: number): Promise<{ state: TakeState; received: number; expected: number | null; complete: boolean }> {
    const record = await this.load(id)
    if (record === null) throw new Error('That take was not started. Start it again.')
    const received = (await this.size(id)) ?? 0
    const expected = record.bytes ?? bytes ?? null
    if (bytes !== undefined && expected !== bytes) return { state: record.state, received, expected, complete: false }
    if (record.state === 'done') return { state: 'done', received, expected, complete: true }
    if (received === 0 || received % 2 !== 0 || (expected !== null && received !== expected)) {
      return { state: record.state, received, expected, complete: false }
    }
    if (record.state === 'queued' || record.state === 'running') return { state: record.state, received, expected, complete: true }
    record.state = 'queued'
    record.completeAt = (this.deps.now ?? Date.now)()
    if (expected !== null) record.bytes = expected
    await this.save(record)
    this.start(id)
    return { state: 'queued', received: expected ?? received, expected, complete: true }
  }

  /** What the computer holds for a take: for the device's resume point, its state and any error. */
  async details(id: string): Promise<{ state: TakeState; received: number; bytes?: number; error?: string } | null> {
    const record = await this.load(id)
    if (record === null) return null
    const received = (await this.size(id)) ?? 0
    return { state: record.state, received, ...(record.bytes === undefined ? {} : { bytes: record.bytes }), ...(record.error === undefined ? {} : { error: record.error }) }
  }

  /** Writes to one take go one at a time, so two pieces that arrive together never interleave. */
  private readonly writes = new Map<string, Promise<unknown>>()

  private serialised<T>(id: string, job: () => Promise<T>): Promise<T> {
    const before = this.writes.get(id) ?? Promise.resolve()
    const next = before.then(job, job)
    this.writes.set(id, next.catch(() => undefined))
    return next
  }

  /** At start: every take that was waiting or running when the app closed carries on. */
  async resume(): Promise<number> {
    let names: string[] = []
    try {
      names = await fsp.readdir(this.deps.dir)
    } catch {
      return 0
    }
    let count = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = await this.load(name.slice(0, -5))
      if (record === null) continue
      if (record.state !== 'queued' && record.state !== 'running') continue
      count += 1
      this.start(record.id)
    }
    return count
  }

  /** Try a failed take again (the message's Retry). */
  async retry(id: string): Promise<boolean> {
    const record = await this.load(id)
    if (record === null || record.state !== 'failed') return false
    record.state = 'queued'
    delete record.error
    await this.save(record)
    this.retried.add(id)
    try {
      await this.deps.retrying?.(record)
    } catch (error) {
      this.deps.log('Dictation take could not mark its message Refining', { id, reason: error instanceof Error ? error.message : String(error) })
    }
    this.start(id)
    return true
  }

  async state(id: string): Promise<TakeRecord | null> {
    return this.load(id)
  }

  /** Only audio already accepted by this queue can be used as an implicitly attached take. */
  async attachedTake(attachments: Attachment[]): Promise<string | null> {
    for (const file of attachments) {
      const id = basename(file.path, '.wav')
      if (!ID_PATTERN.test(id) || file.path !== join(this.deps.dir, `${id}.wav`)) continue
      if (await this.audioAttachment(id) !== null) return id
    }
    return null
  }

  /** Materialise the acknowledged take as a playable attachment, including on retry or restart. */
  async audioAttachment(id: string): Promise<Attachment | null> {
    const record = await this.load(id)
    if (record === null || record.state === 'uploading') return null
    const bytes = await this.size(id)
    if (bytes === null || bytes === 0 || bytes % 2 !== 0 ||
        (record.bytes !== undefined && bytes !== record.bytes)) return null
    const path = join(this.deps.dir, `${id}.wav`)
    const size = bytes + 44
    if ((await fsp.stat(path).catch(() => null))?.size !== size) {
      try {
        const pcm = await fsp.readFile(this.pcmFile(id))
        if (pcm.length !== bytes) return null
        await writeAtomic(path, Buffer.concat([wavHeader(bytes), pcm]))
      } catch (error) {
        this.deps.log('Recording attachment could not be written', { id, reason: error instanceof Error ? error.message : String(error) })
        return null
      }
    }
    return { path, name: `Recording ${id}.wav`, mime: 'audio/wav', size, durationMs: bytes / 32 }
  }

  /**
   * What the agent reads for this take: waits for the clean text, at most `capMs` (default: the take's own cap). A take
   * that is already done answers at once; one that failed or timed out answers with the caption and a note.
   */
  async settled(id: string, capMs?: number, live = ''): Promise<Settled | null> {
    const record = await this.serialised(id, async () => {
      const current = await this.load(id)
      if (current?.state === 'done' && unusableTranscript(current.text ?? current.live)) {
        current.state = 'queued'
        delete current.text
        await this.save(current)
        this.start(id)
      }
      return current
    })
    if (record?.state === 'done') return { id, text: record.text ?? record.live, clean: true, note: null }
    if (record !== null && record.state === 'failed') return { id, text: record.live, clean: false, note: FAILED_NOTE }
    // The audio may still be on its way (the message is in the chat before the device uploads the take): wait for it
    // under the longest cap; once it is here the cap is the take's own.
    const cap = capMs ?? (record === null ? 100_000 : holdCapMs((await this.size(id)) ?? 0))
    const fallback = record?.live ?? live
    return new Promise<Settled>((resolve) => {
      const list = this.waiters.get(id) ?? []
      const timer = cap === Infinity ? undefined : setTimeout(() => finish({ id, text: fallback, clean: false, note: FAILED_NOTE }), cap)
      const finish = (settled: Settled): void => {
        if (timer !== undefined) clearTimeout(timer)
        const waiting = this.waiters.get(id) ?? []
        this.waiters.set(id, waiting.filter((fn) => fn !== finish))
        resolve(settled)
      }
      list.push(finish)
      this.waiters.set(id, list)
      // It may have finished between the look above and now.
      void this.load(id).then((again) => {
        if (again?.state === 'done') finish({ id, text: again.text ?? again.live, clean: true, note: null })
        else if (again?.state === 'failed') finish({ id, text: again.live, clean: false, note: FAILED_NOTE })
      })
    })
  }

  private start(id: string): void {
    if (this.running.has(id)) return
    const job = this.run(id).finally(() => this.running.delete(id))
    this.running.set(id, job)
  }

  private async run(id: string): Promise<void> {
    const record = await this.load(id)
    if (record === null || record.state === 'done') return
    record.state = 'running'
    await this.save(record)
    let result: BatchResult
    try {
      const pcm = await fsp.readFile(this.pcmFile(id))
      await this.audioAttachment(id)
      if (this.deps.keepAudio !== undefined && record.audioKept !== true) {
        // Before the pass, so the audio survives whatever the pass does (a failed take keeps it for Retry and for a later run).
        record.audioKept = (await this.deps.keepAudio(pcm, record).catch(() => null)) !== null
        await this.save(record)
      }
      const extra = { names: record.names ?? [], languages: record.languages ?? [] }
      const transcribe = () => this.deps.batch(pcm, AbortSignal.timeout(passLimitMs(pcm.length)), extra)
      result = await transcribe()
      const captionLength = unusableTranscript(record.live) ? 0 : record.live.trim().length
      const usable = (text: string) => !unusableTranscript(text) && text.trim().length >= Math.min(pcm.length / 32_000 * 3, captionLength / 2)
      if (!result.ok || !usable(result.text)) {
        this.deps.log('Retrying transcription from complete recording', { id, bytes: pcm.length })
        const retry = await transcribe()
        if (retry.ok && usable(retry.text)) result = retry
        else if (result.ok) result = { ok: false, error: 'No usable transcript returned.' }
      }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : 'Could not transcribe that.' }
    }
    if (result.ok && result.text.trim() !== '') {
      record.state = 'done'
      record.text = result.text.trim()
      this.retried.delete(id)
      await this.save(record)
      // Replace first, then free the agent's turn: it must read the clean text, never the caption.
      try {
        await this.deps.replace(record, record.text)
      } catch (error) {
        this.deps.log('Dictation take could not replace its message', { id, reason: error instanceof Error ? error.message : String(error) })
      }
      this.release({ id, text: record.text, clean: true, note: null })
      return
    }
    record.state = 'failed'
    record.error = result.ok ? 'The take came back empty.' : result.error
    await this.save(record)
    this.deps.log('Dictation take failed', { id, reason: record.error })
    if (this.retried.delete(id)) {
      try {
        await this.deps.retryFailed?.(record)
      } catch (error) {
        this.deps.log('Dictation take could not mark its message failed again', { id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    this.release({ id, text: record.live, clean: false, note: FAILED_NOTE })
  }

  private release(settled: Settled): void {
    const list = this.waiters.get(settled.id) ?? []
    this.waiters.delete(settled.id)
    for (const fn of list) fn(settled)
  }

  /** Forget a take altogether (its record and its audio). */
  async drop(id: string): Promise<void> {
    await fsp.rm(this.jsonFile(id), { force: true })
    await fsp.rm(this.pcmFile(id), { force: true })
    this.records.delete(id)
  }

  private jsonFile(id: string): string {
    return join(this.deps.dir, `${id}.json`)
  }

  private pcmFile(id: string): string {
    return join(this.deps.dir, `${id}.pcm`)
  }

  private async size(id: string): Promise<number | null> {
    try {
      return (await fsp.stat(this.pcmFile(id))).size
    } catch {
      return null
    }
  }

  private async load(id: string): Promise<TakeRecord | null> {
    if (!ID_PATTERN.test(id)) return null
    try {
      const record = JSON.parse(await fsp.readFile(this.jsonFile(id), 'utf8')) as TakeRecord
      this.records.set(id, record)
      return record
    } catch {
      return null
    }
  }

  /** One counter for temp names, so two saves of the same take never share a file and lose each other's rename. */
  private saves = 0

  private async save(record: TakeRecord): Promise<void> {
    // A piece arriving while the pass is saving would otherwise write the same .tmp: the rename of one deletes the
    // other's file and the save throws ENOENT (11 Dec 2026, a take uploading while its own pass ran).
    this.saves += 1
    const temp = `${this.jsonFile(record.id)}.${process.pid}.${this.saves}.tmp`
    await fsp.writeFile(temp, JSON.stringify(record))
    await fsp.rename(temp, this.jsonFile(record.id))
  }
}
