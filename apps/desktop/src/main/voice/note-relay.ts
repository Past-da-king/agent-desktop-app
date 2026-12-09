/**
 * A live voice note reaches a phone through the computer the phone is linked to (EVENTS.voiceNote, voice/service.ts
 * noteLive). When ANOTHER brain speaks the note (9 Dec 2026: the main turn ran on the PC while his phone was linked to
 * the server), that computer's events never reach the phone and it waited for the whole saved note.
 *
 * This watches the voice-note rows that replicate here: a live note still being spoken by another brain is pulled from
 * it (peerNoteLive, from byte 0, so nothing is missed) and passed on as the same events its own phone links would have
 * heard, so a phone hears the note as it is spoken whichever brain speaks it. Never relays a relay: the pull asks the
 * speaker only (localOnly), and a note this computer speaks itself is never touched.
 */
import type { DataChange } from '@agent/core'

import type { NoteStreamEvent } from './service'

/** A note row older than this is history (a first sync, a restart), not a note being spoken. */
const FRESH_MS = 2 * 60_000
/** A note is never followed longer than this, whatever happens. */
const MAX_MS = 8 * 60_000
/** No answer at all this long from the speaker: give up, the saved note is the fallback. */
const DEAD_MS = 20_000
const POLL_MS = 300

export interface NoteRelayDeps {
  store: { onChange(listener: (change: DataChange) => void): () => void }
  /** This computer's own device id. */
  self: () => string
  /** A live note's audio from byte `from`, pulled from the brain speaking it (peerNoteLive). */
  pull: (file: string, from: number) => Promise<{ data: Buffer; done: boolean; rate: number } | null>
  /** The same event a speaking computer broadcasts (EVENTS.voiceNote). */
  emit: (event: NoteStreamEvent) => void
  /** Something linked here wants live notes (a phone): without one nothing is pulled. Absent means yes. */
  listening?: () => Promise<boolean> | boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** The file and speaker of a live note being spoken by someone else, or null. */
export function liveNoteOf(row: { kind?: unknown; meta?: unknown; createdAt?: unknown }, self: string, now: number): { file: string } | null {
  if (row.kind !== 'voice_note' || typeof row.meta !== 'string') return null
  if (typeof row.createdAt === 'number' && now - row.createdAt > FRESH_MS) return null
  let meta: Record<string, unknown>
  try { meta = JSON.parse(row.meta) as Record<string, unknown> } catch { return null }
  if (meta['live'] !== true || meta['streaming'] !== true) return null
  const file = meta['file']
  const origin = meta['audioDevice']
  if (typeof file !== 'string' || !/^[\w-]+\.wav$/.test(file) || file.length > 120) return null
  if (typeof origin !== 'string' || origin === '' || origin === self) return null
  return { file }
}

export function watchLiveNotes(deps: NoteRelayDeps): () => void {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const following = new Set<string>()
  const done = new Set<string>()

  const follow = async (file: string): Promise<void> => {
    let offset = 0
    let seq = 0
    const started = now()
    let lastAnswer = started
    try {
      if (deps.listening !== undefined && !(await deps.listening())) return
      for (;;) {
        const at = now()
        if (at - started > MAX_MS) return
        const piece = await deps.pull(file, offset).catch(() => null)
        if (piece === null) {
          if (now() - lastAnswer > DEAD_MS) return
        } else {
          lastAnswer = now()
          const usable = piece.data.length - (piece.data.length % 2)
          if (usable > 0) {
            deps.emit({ file, seq: seq++, rate: piece.rate, data: piece.data.subarray(0, usable).toString('base64') })
            offset += usable
          }
          if (piece.done && usable === 0) {
            deps.emit({ file, seq: seq++, rate: piece.rate, done: true })
            return
          }
        }
        await sleep(POLL_MS)
      }
    } finally {
      following.delete(file)
      done.add(file)
      if (done.size > 200) for (const old of [...done].slice(0, 100)) done.delete(old)
    }
  }

  return deps.store.onChange((change) => {
    if (change.entity !== 'chat_item' || change.row === undefined) return
    const note = liveNoteOf(change.row as { kind?: unknown; meta?: unknown; createdAt?: unknown }, deps.self(), now())
    if (note === null || following.has(note.file) || done.has(note.file)) return
    following.add(note.file)
    void follow(note.file)
  })
}
