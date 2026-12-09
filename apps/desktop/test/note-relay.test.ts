import { describe, expect, it } from 'vitest'
import type { DataChange } from '@agent/core'
import { liveNoteOf, watchLiveNotes } from '../src/main/voice/note-relay'
import type { NoteStreamEvent } from '../src/main/voice/service'

/**
 * 9 Dec 2026: his phone is linked to the server while the PC spoke the voice notes, so the PC's live audio events never
 * reached it and every note waited for the whole saved copy. The brain the phone is linked to now pulls a note another
 * brain is speaking and passes it on as it comes, before the note is finished.
 */
const ME = 'dev_server'
const PC = 'dev_pc'
const NOW = 1_796_812_000_000

function row(over: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    kind: 'voice_note',
    text: 'hello',
    createdAt: NOW,
    meta: JSON.stringify({ file: '1-abcd.wav', durationMs: 0, audioDevice: PC, live: true, streaming: true, ...meta }),
    ...over,
  }
}

function harness(pulls: Array<{ data: Buffer; done: boolean } | null>, listening?: () => boolean) {
  let listener: (change: DataChange) => void = () => undefined
  const events: NoteStreamEvent[] = []
  const asked: number[] = []
  let step = 0
  const stop = watchLiveNotes({
    store: { onChange: (l) => { listener = l; return () => undefined } },
    self: () => ME,
    pull: async (_file, from) => {
      asked.push(from)
      const next = pulls[Math.min(step, pulls.length - 1)] ?? null
      step += 1
      return next === null ? null : { ...next, rate: 24_000 }
    },
    emit: (event) => events.push(event),
    ...(listening === undefined ? {} : { listening }),
    now: () => NOW,
    sleep: async () => undefined,
  })
  return { stop, events, asked, change: (r: unknown) => listener({ entity: 'chat_item', row: r } as unknown as DataChange) }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('a live note spoken by another brain is passed on to the phones linked here', () => {
  it('recognises only a live note being spoken by someone else', () => {
    expect(liveNoteOf(row(), ME, NOW)).toEqual({ file: '1-abcd.wav' })
    expect(liveNoteOf(row(), PC, NOW)).toBeNull()
    expect(liveNoteOf(row({}, { streaming: false }), ME, NOW)).toBeNull()
    expect(liveNoteOf(row({}, { live: false }), ME, NOW)).toBeNull()
    expect(liveNoteOf(row({}, { audioDevice: '' }), ME, NOW)).toBeNull()
    expect(liveNoteOf(row({ createdAt: NOW - 10 * 60_000 }), ME, NOW)).toBeNull()
    expect(liveNoteOf(row({ kind: 'agent' }), ME, NOW)).toBeNull()
  })

  it('sends each piece on as it arrives, before the note is done, then the end', async () => {
    const h = harness([
      { data: Buffer.alloc(480, 1), done: false },
      { data: Buffer.alloc(0), done: false },
      { data: Buffer.alloc(960, 2), done: false },
      { data: Buffer.alloc(0), done: true },
    ])
    h.change(row())
    await settle()
    expect(h.events.map((e) => [e.seq, e.done === true, e.data === undefined ? 0 : Buffer.from(e.data, 'base64').length])).toEqual([
      [0, false, 480],
      [1, false, 960],
      [2, true, 0],
    ])
    // The first audio went out while the speaker was still talking: that is the point.
    expect(h.events[0]?.done).not.toBe(true)
    expect(h.asked).toEqual([0, 480, 480, 1440])
  })

  it('is told once per note, however often the row changes', async () => {
    const h = harness([{ data: Buffer.alloc(480, 1), done: true }, { data: Buffer.alloc(0), done: true }])
    h.change(row())
    h.change(row())
    await settle()
    h.change(row())
    await settle()
    expect(h.events.filter((e) => e.data !== undefined)).toHaveLength(1)
  })

  it('never touches a note this computer speaks, nor one that is finished', async () => {
    const h = harness([{ data: Buffer.alloc(480, 1), done: true }])
    h.change(row({}, { audioDevice: ME }))
    h.change(row({}, { streaming: false }))
    await settle()
    expect(h.asked).toEqual([])
  })

  it('pulls nothing when no phone is linked here', async () => {
    const h = harness([{ data: Buffer.alloc(480, 1), done: true }], () => false)
    h.change(row())
    await settle()
    expect(h.asked).toEqual([])
  })

  it('gives up quietly when the speaker never answers', async () => {
    let t = NOW
    let listener: (change: DataChange) => void = () => undefined
    const asked: number[] = []
    watchLiveNotes({
      store: { onChange: (l) => { listener = l; return () => undefined } },
      self: () => ME,
      pull: async (_f, from) => { asked.push(from); return null },
      emit: () => { throw new Error('nothing to send') },
      now: () => t,
      sleep: async () => { t += 10_000 },
    })
    listener({ entity: 'chat_item', row: row() } as unknown as DataChange)
    await settle()
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.length).toBeLessThan(10)
  })
})
