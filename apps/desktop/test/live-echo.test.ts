/**
 * Loudspeaker self-echo (5 Dec 2026). The same defect Ayanda's phone showed: on a call out loud, the agent's own voice
 * comes back through the microphone, Gemini hears it as the person and the agent answers itself. On the desktop two
 * belts stop it, and both are tested here against a faithful fake socket and no network:
 *
 *  1. `renderer/voice/echo-gate.ts` — a microphone chunk whose level rises and falls with what the speakers are playing
 *     is ours, and never goes to Gemini. He talking over the top is louder than the speakers, and always goes.
 *  2. `main/voice/live.ts` — a finished "you" line that is the agent's own line said again (word for word, or a piece
 *     of it) within 30 s of the agent saying it is not a turn, is not recorded, and is counted.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CallEvent } from '@agent/core'

import { Store } from '../src/main/db'
import { SettingsStore } from '../src/main/settings'
import { LiveSession, type SocketLike } from '../src/main/voice/live'
import { VoiceService } from '../src/main/voice/service'
import { EchoGate, pcmLevel } from '../src/renderer/voice/echo-gate'

// ---- a fake Gemini Live websocket -------------------------------------------------------------

class FakeSocket implements SocketLike {
  binaryType?: string
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  readonly sent: Array<Record<string, unknown>> = []
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  close(): void {}
  open(): void {
    this.onopen?.({})
  }
  push(message: unknown): void {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(message)).buffer })
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

let clock = 1_000_000

function harness(): { session: LiveSession; sockets: FakeSocket[]; events: CallEvent[] } {
  const sockets: FakeSocket[] = []
  const events: CallEvent[] = []
  const session = new LiveSession({
    url: 'wss://live.test/ws',
    key: 'test-key',
    model: 'gemini-test-live',
    voice: 'Kore',
    systemPrompt: 'You are on a call.',
    tools: [],
    socket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    emit: (event) => events.push(event),
    runTool: async () => 'done',
    now: () => clock,
  })
  return { session, sockets, events }
}

async function connected(): Promise<ReturnType<typeof harness> & { socket: FakeSocket }> {
  const h = harness()
  const started = h.session.start()
  const socket = h.sockets[0]!
  socket.open()
  socket.push({ setupComplete: {} })
  await started
  return { ...h, socket }
}

/** The agent says one line, then the clock moves on. */
async function agentSaid(socket: FakeSocket, text: string, after = 0): Promise<void> {
  socket.push({ serverContent: { outputTranscription: { text } } })
  socket.push({ serverContent: { turnComplete: true } })
  await flush()
  clock += after
}

/** One finished "you" turn, as Gemini transcribes the microphone. */
async function said(socket: FakeSocket, text: string): Promise<void> {
  socket.push({ serverContent: { inputTranscription: { text } } })
  socket.push({ serverContent: { turnComplete: true } })
  await flush()
}

beforeEach(() => {
  clock = 1_000_000
})

// ---- the microphone gate ----------------------------------------------------------------------

/** 16 kHz mono PCM16 of `samples` repeats of a block at `amplitude`. */
function pcm(amplitude: number, samples = 400): Uint8Array {
  const bytes = new Uint8Array(samples * 2)
  const view = new DataView(bytes.buffer)
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin(index / 3) * amplitude * 32_767)
    view.setInt16(index * 2, value, true)
  }
  return bytes
}

describe('the microphone gate (what goes to Gemini)', () => {
  it('reads the level of a PCM16 chunk the same way the speaker meter does', () => {
    expect(pcmLevel(pcm(0))).toBe(0)
    expect(pcmLevel(pcm(1))).toBeGreaterThan(0.5)
    expect(pcmLevel(pcm(0.2))).toBeLessThan(pcmLevel(pcm(0.6)))
  })

  it('drops a chunk that rises and falls with what the speakers are playing', () => {
    const gate = new EchoGate()
    // The agent's voice, out loud: a speech-like envelope, loud then quiet then loud, metered the way the player is.
    const envelope = [0.55, 0.2, 0.62, 0.28, 0.5, 0.22, 0.6, 0.3, 0.58, 0.24]
    // What comes back through the microphone is the same shape, quieter: a room and a speaker lose most of it.
    const verdicts = envelope.map((level) => gate.judge(pcm(level * 0.4), pcmLevel(pcm(level))))
    // The first three fill the window; from the fourth on, every one is recognised as ours.
    expect(verdicts.slice(3)).toEqual(['own', 'own', 'own', 'own', 'own', 'own', 'own'])
    expect(gate.dropped).toBe(7)
  })

  it('still recognises its own voice when the echo arrives two chunks late', () => {
    const gate = new EchoGate()
    // No clipping in this envelope: every level is metered below full scale, so the shape is the shape.
    const envelope = [0.3, 0.04, 0.24, 0.05, 0.17, 0.03, 0.29, 0.06, 0.12, 0.04, 0.27, 0.05, 0.2]
    const verdicts = envelope.map((level, index) => {
      // What the microphone hears now is what the speaker played two chunks ago: the room, the speaker and the
      // microphone add that much delay.
      const echo = index >= 2 ? envelope[index - 2]! : 0
      return gate.judge(pcm(echo * 0.4), pcmLevel(pcm(level)))
    })
    expect(verdicts.slice(6).every((verdict) => verdict === 'own')).toBe(true)
  })

  it('lets a quiet sound through rather than guess when the speaker has no shape to match', () => {
    const gate = new EchoGate()
    // A steady tone out of the speaker (hold music, a long vowel) and something quiet under it: nothing to compare.
    const verdicts = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5].map(() => gate.judge(pcm(0.15), pcmLevel(pcm(0.5))))
    expect(verdicts).toEqual(['mine', 'mine', 'mine', 'mine', 'mine', 'mine'])
    expect(gate.dropped).toBe(0)
  })

  it('lets him through while nothing is playing', () => {
    const gate = new EchoGate()
    const verdicts = [0.3, 0.5, 0.2].map((level) => gate.judge(pcm(level), 0))
    expect(verdicts).toEqual(['mine', 'mine', 'mine'])
    expect(gate.dropped).toBe(0)
  })

  it('lets him talk over the top: he is louder than the speakers', () => {
    const gate = new EchoGate()
    const envelope = [0.5, 0.25, 0.55, 0.3]
    for (const level of envelope) gate.judge(pcm(level * 0.4), pcmLevel(pcm(level)))
    // Now he raises his voice over it, louder than the echo of the same words could ever be.
    expect(gate.judge(pcm(0.9), pcmLevel(pcm(0.3)))).toBe('mine')
    expect(gate.judge(pcm(0.85), pcmLevel(pcm(0.35)))).toBe('mine')
  })

  it('never treats silence under a playing speaker as something to drop', () => {
    const gate = new EchoGate()
    for (const level of [0.5, 0.55, 0.5, 0.6]) gate.judge(pcm(0), pcmLevel(pcm(level)))
    expect(gate.dropped).toBe(0)
    expect(gate.passed).toBe(4)
  })
})

// ---- the transcript filter --------------------------------------------------------------------

describe('the transcript filter (what becomes a turn)', () => {
  it('drops a you line that repeats the agent word for word', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, "I'm right here.", 4_200)
    await said(socket, "I'm right here.")
    expect(session.lines.map((line) => [line.who, line.text])).toEqual([['agent', "I'm right here."]])
    expect(session.echoDropped).toBe(1)
  })

  it('drops the beginning of the agent line coming back', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'I can check that for you now.', 900)
    await said(socket, 'I can check that')
    expect(session.lines.map((line) => line.who)).toEqual(['agent'])
    expect(session.echoDropped).toBe(1)
  })

  it('drops the end of the agent line coming back', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'Alright, I will get that started right away.', 700)
    await said(socket, 'get that started right away')
    expect(session.lines.map((line) => line.who)).toEqual(['agent'])
    expect(session.echoDropped).toBe(1)
  })

  it('drops the words said back slightly differently', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'I am always here when you need me.', 1_500)
    await said(socket, 'I am always here when you need me')
    expect(session.echoDropped).toBe(1)
    expect(session.lines.map((line) => line.who)).toEqual(['agent'])
  })

  it('keeps a real answer, even a short one, right after the agent speaks', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'Shall I start that now?', 400)
    await said(socket, 'Yes')
    expect(session.lines.map((line) => [line.who, line.text])).toEqual([
      ['agent', 'Shall I start that now?'],
      ['you', 'Yes'],
    ])
    expect(session.echoDropped).toBe(0)
  })

  it('keeps the same words when they come long after the agent finished', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'I will send that through.', 31_000)
    await said(socket, 'I will send that through.')
    expect(session.lines.filter((line) => line.who === 'you')).toHaveLength(1)
    expect(session.echoDropped).toBe(0)
  })

  it('keeps his own words on a different subject', async () => {
    const { socket, session } = await connected()
    await agentSaid(socket, 'I can check that for you now.', 800)
    await said(socket, 'Switch to DeepSeek please')
    expect(session.lines.filter((line) => line.who === 'you').map((line) => line.text)).toEqual(['Switch to DeepSeek please'])
    expect(session.echoDropped).toBe(0)
  })

  it('only looks back over the last eight agent lines', async () => {
    const { socket, session } = await connected()
    // Nine clearly different sentences, so the ninth-from-last can be told apart by its words alone.
    const sentences = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India']
    for (const sentence of sentences) await agentSaid(socket, sentence, 500)
    await said(socket, 'Alpha')
    expect(session.echoDropped).toBe(0)
    expect(session.lines.filter((line) => line.who === 'you')).toHaveLength(1)
  })
})

// ---- the call record ---------------------------------------------------------------------------

describe('what the call row says was dropped', () => {
  let dir = ''
  let store: Store
  let settings: SettingsStore
  let sockets: FakeSocket[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-echo-'))
    store = new Store(join(dir, 'agent.db'))
    settings = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test' })
    const secrets = new Map<string, string>([['geminiKey', 'test-key']])
    sockets = []
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function service(): VoiceService {
    const secrets = new Map<string, string>([['geminiKey', 'test-key']])
    return new VoiceService({
      secrets: {
        get: (name) => secrets.get(name) ?? null,
        set: (name, value) => void secrets.set(name, value),
        delete: (name) => void secrets.delete(name),
      },
      settings,
      store,
      runner: { send: async () => undefined, state: () => ({ running: false, waiting: [] }) },
      emit: () => undefined,
      socket: (url) => {
        const socket = new FakeSocket(url)
        sockets[0] = socket
        setTimeout(() => {
          socket.open()
          socket.push({ setupComplete: {} })
        }, 0)
        return socket
      },
      now: () => clock,
      platform: 'linux',
      timeZone: 'UTC',
    })
  }

  it('counts the echo dropped on the call in its chat row', async () => {
    const voice = service()
    await voice.callStart()
    await flush()
    const socket = sockets[0]!
    socket.push({ serverContent: { outputTranscription: { text: 'Always here when you need me.' } } })
    socket.push({ serverContent: { turnComplete: true } })
    clock += 2_000
    socket.push({ serverContent: { inputTranscription: { text: 'Always here when you need me.' } } })
    socket.push({ serverContent: { turnComplete: true } })
    await flush()
    const summary = await voice.callEnd(3)
    expect(summary).not.toBeNull()
    const row = await store.get('chat_item', summary!.itemId)
    const meta = JSON.parse(row!.meta) as { echo?: { transcripts: number; chunks: number }; lines: unknown[] }
    expect(meta.echo).toEqual({ transcripts: 1, chunks: 3 })
    expect(meta.lines).toHaveLength(1)
  })
})
