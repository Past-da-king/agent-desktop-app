import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@agent/core'
import { Store } from '../src/main/db'
import { buildToolset } from '../src/main/runtime/toolset'
import { coverage, liveNote, liveScript, readerPrompt } from '../src/main/voice/live-note'
import { VoiceService, type NoteStreamEvent } from '../src/main/voice/service'
import { startFakeLive, type FakeLive, type LiveConnection } from './fake-live'
import { testContext, toolNamed } from './support'
import { RPC_EVENTS } from '../src/shared/rpc-methods'
import { EVENTS } from '../src/shared/channels'

/**
 * 9 Dec 2026: voice notes are spoken by a Live model and streamed to his phone as they are said (first audio in about
 * a second, measured: 0.9 s against 7.4 s for the whole file from the speech model). The saved copy is still written,
 * and a note Live got wrong or broke off is made again by the speech model.
 */
const dirs: string[] = []
const stores: Store[] = []
let live: FakeLive | undefined
afterEach(async () => {
  await live?.close(); live = undefined
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SCRIPT = 'Hey, quick update. The PDF is on your phone now, and nothing else needs you tonight.'
const pcm = (n: number) => Buffer.alloc(n, 1).toString('base64')

/** A Live endpoint that speaks `pieces` audio chunks with `said` as its transcript, or misbehaves. */
function speaker(pieces: number, said: string, mode: 'ok' | 'silent' | 'breaks' = 'ok') {
  return (c: LiveConnection, m: Record<string, unknown>) => {
    if (m['setup'] !== undefined) { c.send({ setupComplete: {} }); return }
    if (m['clientContent'] === undefined) return
    if (mode === 'silent') return
    for (let i = 0; i < pieces; i++) {
      c.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm(480) } }] } } })
      if (mode === 'breaks' && i === 0) { c.close(1011); return }
    }
    c.send({ serverContent: { outputTranscription: { text: said } } })
    c.send({ serverContent: { turnComplete: true } })
  }
}

function service(url: string, options: { liveModel?: boolean; stream?: boolean } = {}) {
  const store = new Store(':memory:'); stores.push(store)
  const dir = mkdtempSync(join(tmpdir(), 'live-note-')); dirs.push(dir)
  const events: NoteStreamEvent[] = []
  let ttsCalls = 0
  const models = [{ name: 'models/gemini-3.8-flash-tts' }, ...(options.liveModel === false ? [] : [{ name: 'models/gemini-3.8-live' }])]
  const voice = new VoiceService({
    secrets: { get: (name) => name === 'geminiKey' ? 'fake-key' : null, set: () => {}, delete: () => {} },
    settings: { get: () => DEFAULT_SETTINGS, save: () => {} }, store,
    runner: { send: async () => {}, state: () => ({ running: false, waiting: [] }) },
    emit: () => {}, notesDir: dir, noteDevice: () => 'server',
    ...(options.stream === false ? {} : { noteStream: (e: NoteStreamEvent) => { events.push(e) } }),
    socket: (u) => new (globalThis as unknown as { WebSocket: new (u: string) => never }).WebSocket(u.replace(/^wss:\/\/[^?]+/, url)),
    fetchImpl: (async (u: string) => {
      if (u.includes('/models')) return new Response(JSON.stringify({ models }))
      ttsCalls++
      return new Response(JSON.stringify({ steps: [{ type: 'model_output', content: [{ type: 'audio', data: Buffer.alloc(4800).toString('base64') }] }] }))
    }) as typeof fetch,
  })
  return { store, voice, events, tts: () => ttsCalls }
}

async function note(h: ReturnType<typeof service>) {
  const tools = buildToolset({ store: h.store, voiceNotes: () => h.voice })
  const said = await toolNamed(tools, 'voice_note').run({ script: SCRIPT, style: 'upbeat' }, testContext())
  const row = (await h.store.list('chat_item')).find((r) => r.kind === 'voice_note')!
  return { said: String(said), row }
}

async function settled(h: ReturnType<typeof service>, file: string) {
  for (let i = 0; i < 100; i++) {
    const row = (await h.store.list('chat_item')).find((r) => r.kind === 'voice_note')!
    const meta = JSON.parse(row.meta as string) as Record<string, unknown>
    if (meta['streaming'] !== true && h.voice.noteAudio(file) !== null) return meta
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('the note never settled')
}

describe('live voice notes', () => {
  it('streams every piece to the phone as it is spoken, then saves the note and marks the row done', async () => {
    live = await startFakeLive(speaker(3, SCRIPT))
    const h = service(live.url)
    const { said, row } = await note(h)
    expect(said).toContain('playing for them now')
    const meta = JSON.parse(row.meta as string) as { file: string; streaming?: boolean; live?: boolean }
    expect(meta.live).toBe(true)
    const done = await settled(h, meta.file)
    expect(done['durationMs']).toBe(30)
    expect(done['redone']).toBeUndefined()
    const audio = h.events.filter((e) => e.data !== undefined)
    expect(audio).toHaveLength(3)
    expect(audio.every((e) => e.file === meta.file && e.rate === 24000)).toBe(true)
    expect(h.events.map((e) => e.seq)).toEqual([0, 1, 2, 3])
    expect(h.events.at(-1)).toMatchObject({ done: true, failed: false })
    expect(h.voice.noteAudio(meta.file)?.subarray(0, 4).toString()).toBe('RIFF')
    expect(h.tts()).toBe(0)
    // Live was told to be only a voice, with the style, and got the script without vocal tags.
    const setup = live.connections[0]!.received.find((m) => m['setup'] !== undefined)!['setup'] as Record<string, unknown>
    expect(JSON.stringify(setup)).toContain('word for word')
    expect(JSON.stringify(setup)).toContain('gemini-3.8-live')
  })

  it('a note Live got wrong is made again by the speech model for the saved copy', async () => {
    live = await startFakeLive(speaker(2, 'Hey, quick update.'))
    const h = service(live.url)
    const { row } = await note(h)
    const meta = JSON.parse(row.meta as string) as { file: string }
    const done = await settled(h, meta.file)
    expect(done['redone']).toBe(true)
    expect(h.tts()).toBe(1)
    expect(h.events.at(-1)).toMatchObject({ done: true, failed: true })
  })

  it('a note Live breaks off is made again too', async () => {
    live = await startFakeLive(speaker(3, SCRIPT, 'breaks'))
    const h = service(live.url)
    const { row } = await note(h)
    const done = await settled(h, (JSON.parse(row.meta as string) as { file: string }).file)
    expect(done['redone']).toBe(true)
  })

  it('no audio in time, no live model, or no stream: the note is made the usual way', async () => {
    for (const [mode, options] of [['silent', {}], ['ok', { liveModel: false }], ['ok', { stream: false }]] as const) {
      live = await startFakeLive(speaker(1, SCRIPT, mode))
      const h = service(live.url, options)
      const started = Date.now()
      const { said, row } = await note(h)
      expect(said).toContain('The voice note is in the chat')
      expect(JSON.parse(row.meta as string)['live']).toBeUndefined()
      expect(h.tts()).toBe(1)
      if (mode === 'silent') expect(Date.now() - started).toBeLessThan(12_000)
      await live.close(); live = undefined
    }
  }, 30_000)

  it('a fetch of a note still being spoken waits for its saved copy (an older phone asks at once)', async () => {
    live = await startFakeLive(speaker(2, SCRIPT))
    const h = service(live.url)
    const { row } = await note(h)
    const file = (JSON.parse(row.meta as string) as { file: string }).file
    const audio = await h.voice.noteAudioForDevice(file)
    expect(audio?.subarray(0, 4).toString()).toBe('RIFF')
  })
})

describe('reading word for word', () => {
  it('linked devices may hear the live note event (9 Dec 2026: they never did)', () => {
    expect(RPC_EVENTS.has(EVENTS.voiceNote)).toBe(true)
  })
  it('counts the share of the script that was said', () => {
    expect(coverage('One two three four.', 'one two three four')).toBe(1)
    expect(coverage('One two three four.', 'one two')).toBe(0.5)
    expect(coverage('Hello <laugh> there.', 'hello there')).toBe(1)
  })
  it('vocal tags are taken out for Live and the style goes in the instruction', () => {
    expect(liveScript('Right <short pause> so.')).toBe('Right so.')
    expect(readerPrompt('')).toContain('warm and relaxed')
    expect(readerPrompt('calm and serious')).toContain('calm and serious')
  })
  it('liveNote rejects when the socket fails before any audio', async () => {
    await expect(liveNote({
      url: 'ws://127.0.0.1:1/none', key: 'k', model: 'm', voice: 'Kore', script: 'Hi.', style: '', onAudio: () => {},
      socket: (u) => new (globalThis as unknown as { WebSocket: new (u: string) => never }).WebSocket(u),
    })).rejects.toThrow()
  })
})

describe('his voice message plays from its take', () => {
  it('serves take-<id>.wav from the queued recording as a 16 kHz WAV', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    live = await startFakeLive(speaker(1, SCRIPT))
    const h = service(live.url)
    const dir = (h.voice as unknown as { deps: { notesDir: string } }).deps.notesDir
    mkdirSync(join(dir, 'pending-takes'), { recursive: true })
    writeFileSync(join(dir, 'pending-takes', 'v1.pcm'), Buffer.alloc(32_000))
    const wav = h.voice.noteAudio('take-v1.wav')!
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(16_000)
    expect(h.voice.noteAudio('take-none.wav')).toBeNull()
    expect(h.voice.noteAudio('take-../x.wav')).toBeNull()
  })
})
