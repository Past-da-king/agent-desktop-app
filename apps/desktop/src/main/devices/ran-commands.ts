/**
 * The commands this node has started for other devices, kept on disk so none runs twice (23 Dec 2026). One command can
 * arrive again after this app restarted: the brain resends what was not answered, and its replicated row is swept at
 * start. A memory-only list forgot them, so a run_code ran a second time.
 *
 * One small file per command id, created (exclusively) and synced BEFORE the command runs, then marked with how it
 * ended. A file that says only "started", or cannot be read, means the app stopped part way: the command may have done
 * some, all or none of its work, so it is never run again and the brain is told the result is unknown.
 */
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** A brain stops sending a command at most 20 minutes after it was made; a day leaves room for clocks that disagree. */
export const RAN_KEEP_MS = 24 * 60 * 60_000
const PRUNE_EVERY_MS = 60 * 60_000
/** How an answer starts when nobody can say whether the command finished. The brain reads it (device-tools.ts). */
export const RESULT_UNKNOWN = 'Result unknown'

interface Kept {
  id: string
  name: string
  startedAt?: number
  endedAt?: number
  ok?: boolean
}

/** What to answer for a command that was already started here. */
export interface AlreadyRan {
  ok: boolean
  text: string
}

export class RanCommands {
  private prunedAt = 0

  constructor(private readonly dir: string) {}

  /**
   * Take a command id before running it. Null: it is new and now on disk, run it. Otherwise what to answer instead.
   * Throws when it cannot be saved (a full disk): then it must not run, because a repeat could not be recognised.
   */
  claim(id: string, name: string): AlreadyRan | null {
    mkdirSync(this.dir, { recursive: true })
    this.prune()
    const file = this.fileOf(id)
    let fd: number
    try {
      fd = openSync(file, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.answerFor(file, name)
      throw error
    }
    try {
      writeFileSync(fd, JSON.stringify({ id, name, startedAt: Date.now() } satisfies Kept))
      fsyncSync(fd)
    } catch (error) {
      closeSync(fd)
      rmSync(file, { force: true })
      throw error
    }
    closeSync(fd)
    this.syncDir()
    return null
  }

  /** The command ended. If this cannot be written, the file still says "started" and a repeat is answered as unknown. */
  finish(id: string, name: string, ok: boolean): void {
    try {
      writeFileSync(this.fileOf(id), JSON.stringify({ id, name, endedAt: Date.now(), ok } satisfies Kept))
    } catch {
      // Left as started: never "done" without knowing it.
    }
  }

  private answerFor(file: string, name: string): AlreadyRan {
    let kept: Partial<Kept> = {}
    try {
      kept = JSON.parse(readFileSync(file, 'utf8')) as Partial<Kept>
    } catch {
      // Cut off by the crash itself: started is all that is known.
    }
    if (kept.ok === true) return { ok: true, text: `Already ran: ${name} finished on this device earlier and was not run again. Its output was not kept.` }
    if (kept.ok === false) return { ok: false, text: `Already ran: ${name} ended with an error on this device earlier and was not run again.` }
    return { ok: false, text: `${RESULT_UNKNOWN}: this device restarted while ${name} was running, so it may have done all, part or none of its work. It was not run again. Check what it changed before sending it again.` }
  }

  private fileOf(id: string): string {
    return join(this.dir, `${createHash('sha256').update(id).digest('hex')}.json`)
  }

  /** The new file's name must survive a power cut too. Windows cannot sync a folder and does not need it. */
  private syncDir(): void {
    try {
      const fd = openSync(this.dir, 'r')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch {
      // Not supported here.
    }
  }

  private prune(): void {
    const now = Date.now()
    if (now - this.prunedAt < PRUNE_EVERY_MS) return
    this.prunedAt = now
    for (const name of readdirSync(this.dir)) {
      const file = join(this.dir, name)
      const info = statSync(file, { throwIfNoEntry: false })
      if (info !== undefined && now - info.mtimeMs > RAN_KEEP_MS) rmSync(file, { force: true })
    }
  }
}
