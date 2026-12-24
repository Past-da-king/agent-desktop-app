/**
 * Voice in the main process: the Gemini key, dictation, read-aloud and the live call.
 *
 * The voice agent knows the person from the same prompt the main agent uses (memory, goals, tasks),
 * plus the last few chat messages, and hands real work to the main runner. When the call ends its
 * transcript lands in the chat as one compact `call` row; anything it showed is already there as an
 * agent message.
 */
import { unusableTranscript } from '../dictation/failure'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  CallEvent,
  CallSummary,
  CallVisual,
  ChatItem,
  DeviceCall,
  DictationModelList,
  LiveTokenResult,
  EnvironmentReport,
  RunState,
  Settings,
  ToolContext,
  VoiceResult,
} from '@agent/core'
import { DICTATION_MODELS, dictationCentsPerMinute } from '@agent/core'

import { buildSystemPrompt } from '../runtime/prompt'
import { mergeTurn, sessionOf, type LiveTurn } from '../runtime/live-calls'
import { promptRulesFor } from '../runtime/prompt-rules'
import { callVia, senderLine, viaFromMeta, type ChatVia } from '../../shared/sender'
import { listWhere, type DataStore } from '../runtime/data'
import { vocabularyFrom } from '../memory/vocabulary'
import { visualMarkdown, voiceTools } from '../tools/voice'
import {
  DEFAULT_CHOICE,
  LIVE_TOKEN_URL,
  LIVE_URL,
  mintLiveToken,
  checkKey,
  describeMediaWithGemini as geminiDescribeMedia,
  explain,
  listDictationModels,
  speak as speakText,
  transcribe as transcribeAudio,
  voiceNoteAudio,
  wavOf,
  OUTPUT_RATE,
  type GeminiDeps,
  type ModelChoice,
} from './gemini'
import type { AntigravityMediaClient } from './antigravity'
import { VoiceKeyring } from './keyring'
import { routeTranscription } from './groq'
import { LiveSession, type SocketFactory, type SocketLike } from './live'
import { coverage, liveNote, MIN_COVERAGE } from './live-note'
import type { RecordingHandle, Recordings } from '../recordings/store'

export interface VoiceSecrets {
  get(name: string): string | null
  set(name: string, value: string): void
  delete(name: string): void
}

export interface VoiceSettings {
  get(): Settings
  save(patch: Partial<Settings>): unknown
}

export interface VoiceRunner {
  /** runner.send: the call's hand-off goes to the main chat labelled as from the call (`via`), never as his words. */
  send(text: string, attachments?: [], chat?: string, origin?: undefined, via?: ChatVia): Promise<void>
  state(): RunState
}

export interface VoiceDeps {
  secrets: VoiceSecrets
  settings: VoiceSettings
  store: DataStore
  runner: VoiceRunner
  emit: (event: CallEvent) => void
  socket?: SocketFactory
  fetchImpl?: typeof fetch
  now?: () => number
  platform?: string
  environment?: () => EnvironmentReport | null
  timeZone?: string
  /** Where voice notes are saved on this computer. */
  notesDir?: string
  /**
   * The Vault's backup voice keys, in the order they should be tried after the voice key in Settings
   * (voice/keyring.ts). Read on every call, so a key added to the Vault works for the next note.
   */
  backupKeys?: () => string[]
  /** The person's own Groq key for transcription, read on every call (voice/groq.ts); null or absent means Gemini. */
  groqKey?: () => string | null
  /** Gemini AI Pro via Antigravity CLI (`agy`), for transcription and video/audio understanding (voice/antigravity.ts). */
  antigravity?: AntigravityMediaClient
  /** One line per transcription naming the path it took. Never audio, never a key. */
  log?: (message: string, fields: Record<string, unknown>) => void
  /** Device that owns a saved note, and read-only fallback for replicated notes. */
  noteDevice?: () => string
  remoteNoteAudio?: (file: string) => Promise<Buffer | null>
  /** A live note being spoken on another computer, from byte `from` (peer-audio.ts peerNoteLive). */
  remoteNoteLive?: (file: string, from: number) => Promise<{ data: Buffer; done: boolean; rate: number } | null>
  /**
   * Where a live voice note's audio goes as it is spoken (EVENTS.voiceNote to every linked device). Without it notes are
   * made the usual way, whole, by the speech model.
   */
  noteStream?: (event: NoteStreamEvent) => void
  /** His recordings, written to disk as they happen (recordings/store.ts): calls and a linked device's mic. */
  recordings?: Pick<Recordings, 'begin' | 'open'>
}

/** One piece of a live voice note on its way to the phone; the last one has `done` (and `failed` when it will be made again). */
export interface NoteStreamEvent {
  file: string
  seq: number
  rate: number
  data?: string
  done?: boolean
  failed?: boolean
}

/** A live voice note under way: its file name, and `done`, settled when the saved copy is written. */
export interface LiveNoteStarted {
  file: string
  done: Promise<{ durationMs: number; redone: boolean }>
}

/** A call's words as one transcript: who said what, in order. */
export function callTranscript(lines: ReadonlyArray<{ who: string; text: string }>): string {
  return lines
    .filter((line) => line.who !== 'note' && line.text.trim() !== '')
    .map((line) => `${line.who === 'you' ? 'You' : 'Agent'}: ${line.text.trim()}`)
    .join('\n')
}

const KEY = 'geminiKey'

/** The longest one transcription call may take. */
export const TRANSCRIBE_MAX_MS = 150_000

/** How long a recording of `bytes` (16 kHz PCM16) may take to transcribe: 30 s, plus one for every two said. */
export function transcribeLimitMs(bytes: number): number {
  const seconds = bytes / (16_000 * 2)
  return Math.min(TRANSCRIBE_MAX_MS, Math.round(30_000 + seconds * 500))
}
const RECENT_CHAT = 12
// Half an hour: a voice note is not a dictation clip, and his eight minute note was already near the old ten minute
// ceiling (11 Dec 2026). Longer audio is uploaded rather than sent inline (voice/gemini.ts).
const MAX_DICTATION_BYTES = 16_000 * 2 * 60 * 30
const MAX_CHUNK_BYTES = 64 * 1024

export class VoiceService {
  private readonly deps: VoiceDeps
  private readonly now: () => number
  private choice: ModelChoice = DEFAULT_CHOICE
  private checked = false
  /** The dictation models Google listed for the voice key, asked once a session (null until a listing worked). */
  private dictationList: DictationModelList | null = null
  private call: LiveSession | null = null
  /** The call's microphone on disk, with its words as they come. */
  private callRec: RecordingHandle | null = null
  private visuals: CallVisual[] = []
  private handoffs = 0
  /** Every key a voice note may speak with, and which of them are resting after a quota (voice/keyring.ts). */
  private readonly ring: VoiceKeyring

  constructor(deps: VoiceDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.ring = new VoiceKeyring({
      primary: () => this.key(),
      backups: () => deps.backupKeys?.() ?? [],
      now: () => this.now(),
    })
  }

  private key(): string | null {
    const value = this.deps.secrets.get(KEY)
    return value === null || value.trim() === '' ? null : value.trim()
  }

  private gemini(): GeminiDeps {
    return {
      key: () => this.key(),
      // The voice key first, then the Vault backups, with the ones resting after a quota left out.
      keyList: () => this.ring.keys(),
      keyExhausted: (key, until) => this.ring.exhausted(key, until),
      now: () => this.now(),
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
    }
  }

  /** Any key this computer can speak with: the voice key in Settings, or a Vault backup. */
  private anyKey(): boolean {
    return this.key() !== null || this.ring.keys().length > 0
  }

  setKey(raw: string): void {
    const value = raw.trim()
    if (value === '') this.deps.secrets.delete(KEY)
    else this.deps.secrets.set(KEY, value)
    this.choice = DEFAULT_CHOICE
    this.dictationList = null
    this.deps.settings.save({ hasVoiceKey: value !== '' })
  }

  /**
   * The dictation picker's models (9 Dec 2026): what Google lists for the voice key, so a model it adds (gemini-4-hydrogen)
   * shows up without a new build. Asked once and kept for the session; with no key, or when Google cannot be asked, the
   * fixed DICTATION_MODELS (not kept, so the next look tries again). A known price stays on its model; no price is guessed.
   */
  async dictationModels(): Promise<DictationModelList> {
    const agyFlag = this.deps.antigravity?.signedIn() === true ? { antigravityAvailable: true as const } : {}
    if (this.dictationList !== null) return { ...this.dictationList, ...agyFlag }
    const fallback: DictationModelList = { models: DICTATION_MODELS.map((model) => ({ ...model })), live: false, ...agyFlag }
    if (!this.anyKey()) return fallback
    const listed = await listDictationModels(this.gemini(), AbortSignal.timeout(15_000))
    if (listed === null) return fallback
    const models = listed.map((model) => {
      const cents = dictationCentsPerMinute(model.id)
      return cents === undefined ? { id: model.id, label: model.label } : { id: model.id, label: model.label, centsPerMinute: cents }
    })
    this.dictationList = { models, live: true }
    return { ...this.dictationList, ...agyFlag }
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    const result = await checkKey(this.gemini())
    if (result.choice !== undefined) this.choice = result.choice
    this.checked = result.ok
    return { ok: result.ok, message: result.message }
  }

  /**
   * One recording to text in one call. Always bounded: `timeoutMs` (by default scaled to the recording, at most
   * TRANSCRIBE_MAX_MS) or `signal`, whichever comes first, ends it with a plain error instead of a wait that never ends.
   */
  async transcribe(
    pcm: Buffer,
    options: {
      names?: string[]
      /** The languages he speaks, so the speech model does not have to guess (voice/gemini.ts). */
      languageCodes?: string[]
      /** 'smart' tidies fillers and formatting; 'verbatim' keeps every word as said. */
      mode?: 'verbatim' | 'smart'
      signal?: AbortSignal
      timeoutMs?: number
      phoneTake?: boolean
    } = {},
  ): Promise<VoiceResult<{ text: string }>> {
    const settings = this.deps.settings.get()
    const provider = settings.transcriptionProvider
    const agy = this.deps.antigravity
    const agyReady = provider !== 'gemini' && (agy?.available() ?? false)
    const groqReady = provider !== 'gemini' && (this.deps.groqKey?.() ?? null) !== null
    if (!this.anyKey() && !groqReady && !agyReady) return { ok: false, error: 'Add a Gemini key in Settings to talk.' }
    if (pcm.length === 0) return { ok: true, text: '' }
    if (pcm.length > MAX_DICTATION_BYTES) return { ok: false, error: 'That recording is too long. Keep it under ten minutes.' }
    const timeoutMs = options.timeoutMs ?? transcribeLimitMs(pcm.length)
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    const hydrogenTimeout = options.phoneTake ? Math.min(timeoutMs / 2, transcribeLimitMs(pcm.length)) : timeoutMs
    try {
      let names = options.names ?? []
      if (names.length === 0 && typeof (this.deps.store as Partial<DataStore> | undefined)?.list === 'function') {
        try {
          names = vocabularyFrom(await this.deps.store.list('memory')).names
        } catch {
          // Best-effort memory vocabulary lookup; never blocks transcription.
        }
      }
      // Every transcription goes through the router: smart routing (Groq fast first, Antigravity on garbled /
      // mangled proper nouns / non-English / > 60 s, Gemini API fallback), direct Antigravity, or Gemini API only.
      const { text } = await routeTranscription(
        {
          provider,
          ...(options.phoneTake ? { phoneTake: true } : {}),
          key: () => this.deps.groqKey?.() ?? null,
          ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
          model: settings.groqModel,
          names,
          signal,
          ...(this.deps.log === undefined ? {} : { log: this.deps.log }),
          hasGeminiKey: () => this.anyKey(),
          ...(agy === undefined
            ? {}
            : {
                antigravity: {
                  available: () => agy.available(),
                  transcribe: async () =>
                    (
                      await agy.transcribe(pcm, {
                        names,
                        signal: options.phoneTake ? AbortSignal.any([signal, AbortSignal.timeout(hydrogenTimeout)]) : signal,
                        timeoutMs: hydrogenTimeout,
                      })
                    ).text,
                },
              }),
          gemini: () =>
            transcribeAudio(this.gemini(), pcm, this.choice, {
              names,
              ...(options.languageCodes === undefined ? {} : { languageCodes: options.languageCodes }),
              ...(options.mode === undefined ? {} : { mode: options.mode }),
              model: options.phoneTake && provider === 'groq' ? 'gemini-3.5-flash-lite' : settings.dictationModel,
              signal,
            }),
        },
        pcm,
      )
      if (options.phoneTake && unusableTranscript(text)) return { ok: false, error: 'No usable transcript returned.' }
      return { ok: true, text }
    } catch (error) {
      if (options.phoneTake) return { ok: false, error: 'Phone audio transcription failed.' }
      return { ok: false, error: explain(error) }
    }
  }

  /** Fallback video/audio understanding via Gemini API when Antigravity (`agy`) is unavailable or rate-limited. */
  async describeMediaWithGemini(
    bytes: Buffer,
    mimeType: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; model: string } | null> {
    if (!this.anyKey()) return null
    const settings = this.deps.settings.get()
    return geminiDescribeMedia(this.gemini(), bytes, mimeType, prompt, this.choice, {
      model: settings.dictationModel,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  hasKey(): boolean {
    return this.key() !== null
  }

  /** Something can write a recording down: Gemini key, Antigravity (`agy`), or the person's own Groq key. */
  canTranscribe(): boolean {
    const provider = this.deps.settings.get().transcriptionProvider
    return (
      this.key() !== null ||
      (this.deps.groqKey?.() ?? null) !== null || (provider !== 'gemini' && (this.deps.antigravity?.available() ?? false))
    )
  }

  /** A voice note: the agent's own script said in `style`, saved as a WAV under notesDir. */
  async note(script: string, style: string): Promise<{ ok: true; file: string; durationMs: number } | { ok: false; error: string }> {
    if (!this.anyKey()) return { ok: false, error: 'Add a Gemini key in Settings to send voice notes.' }
    const dir = this.deps.notesDir
    if (dir === undefined) return { ok: false, error: 'Voice notes are not available in this build.' }
    try {
      // The first note of a session asks the key which speech models it has, newest first.
      if (!this.checked) await this.check()
      const { pcm } = await voiceNoteAudio(this.gemini(), script, this.deps.settings.get().voiceName || 'Kore', style, this.choice)
      mkdirSync(dir, { recursive: true })
      const file = `${this.now()}-${randomBytes(4).toString('hex')}.wav`
      writeFileSync(join(dir, file), wavOf(pcm))
      return { ok: true, file, durationMs: Math.round((pcm.length / 2 / OUTPUT_RATE) * 1000) }
    } catch (error) {
      return { ok: false, error: explain(error) }
    }
  }

  /** Live notes still being spoken, by file: a fetch of one waits for its saved copy. */
  private readonly speaking = new Map<string, Promise<unknown>>()
  /** What each live note has said so far, kept a few minutes, so a player that asks (the PC) can play it as it comes. */
  private readonly spoken = new Map<string, { pieces: Buffer[]; bytes: number; done: boolean }>()

  /** A live note's audio from byte `from` on; null when this computer is not speaking it (play the saved note). */
  noteLiveAudio(file: string, from: number): { data: Buffer; done: boolean; rate: number } | null {
    const held = this.spoken.get(file)
    if (held === undefined) return null
    const all = Buffer.concat(held.pieces)
    held.pieces = [all]
    return { data: all.subarray(Math.min(from, all.length)), done: held.done, rate: OUTPUT_RATE }
  }

  async noteLiveForDevice(file: string, from: number, localOnly = false): Promise<{ data: Buffer; done: boolean; rate: number } | null> {
    if (!/^[\w-]+\.wav$/.test(file) || file.length > 120) return null
    const local = this.noteLiveAudio(file, from)
    if (local !== null || localOnly || this.deps.remoteNoteLive === undefined) return local
    return this.deps.remoteNoteLive(file, from)
  }

  /**
   * A live voice note (live-note.ts): a Live model reads the script and every piece of audio goes to his phone as it is
   * spoken, so he hears it in about a second. Resolves once the first audio is out, with the file name; `done` settles
   * when the saved copy is written. When Live left too much out or broke off, the saved copy is made by the speech model.
   * Null when a live note is not possible here (no stream, no key, no live model, no audio in time): the caller then
   * makes the note the usual way.
   */
  async noteLive(script: string, style: string): Promise<LiveNoteStarted | null> {
    const stream = this.deps.noteStream
    const dir = this.deps.notesDir
    if (stream === undefined || dir === undefined || !this.anyKey()) return null
    if (!this.checked) await this.check().catch(() => undefined)
    const model = this.choice.notes?.[0]
    const key = this.ring.keys()[0]
    if (model === undefined || key === undefined) return null
    const file = `${this.now()}-${randomBytes(4).toString('hex')}.wav`
    const voice = this.deps.settings.get().voiceName || 'Kore'
    let seq = 0
    const held = { pieces: [] as Buffer[], bytes: 0, done: false }
    this.spoken.set(file, held)
    const send = (event: Omit<NoteStreamEvent, 'file' | 'seq' | 'rate'>): void => {
      if (event.data !== undefined) { const pcm = Buffer.from(event.data, 'base64'); held.pieces.push(pcm); held.bytes += pcm.length }
      if (event.done === true) held.done = true
      try { stream({ file, seq: seq++, rate: OUTPUT_RATE, ...event }) } catch { /* a device gone mid-note */ }
    }
    let heard: () => void = () => undefined
    const first = new Promise<'started'>((resolve) => { heard = () => resolve('started') })
    const run = liveNote({
      url: LIVE_URL, key, model, voice, script, style,
      socket: this.deps.socket ?? nodeSocket,
      onFirstAudio: () => heard(),
      onAudio: (pcm) => send({ data: pcm.toString('base64') }),
    })
    const outcome = await Promise.race([first, run.then(() => 'started' as const, () => 'failed' as const)])
    if (outcome === 'failed') { this.spoken.delete(file); return null }
    const done = (async () => {
      let pcm: Buffer | null = null
      try {
        const result = await run
        // No transcript at all is no evidence against the audio; a transcript that misses words is.
        if (result.said === '' || coverage(script, result.said) >= MIN_COVERAGE) pcm = result.pcm
      } catch { /* broke off: made again below */ }
      send({ done: true, failed: pcm === null })
      const redone = pcm === null
      if (pcm === null) pcm = (await voiceNoteAudio(this.gemini(), script, voice, style, this.choice)).pcm
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, file), wavOf(pcm))
      return { durationMs: Math.round((pcm.length / 2 / OUTPUT_RATE) * 1000), redone }
    })()
    this.speaking.set(file, done.catch(() => undefined))
    void done.catch(() => undefined).finally(() => {
      this.speaking.delete(file)
      held.done = true
      // A player that started late still gets the end; after that the saved note is the one to play.
      setTimeout(() => this.spoken.delete(file), 5 * 60_000).unref?.()
    })
    return { file, done }
  }

  /** A saved note's audio, for the chat's player. Only plain note names: nothing outside notesDir. */
  noteAudio(file: string): Buffer | null {
    const dir = this.deps.notesDir
    // His own voice message: the take's recording (16 kHz PCM, kept under pending-takes) as a WAV.
    const take = /^take-([\w-]{1,64})\.wav$/.exec(file)
    if (take !== null && dir !== undefined) {
      try {
        return wavOf(readFileSync(join(dir, 'pending-takes', `${take[1]}.pcm`)), 16_000)
      } catch {
        return null
      }
    }
    if (dir === undefined || !/^[\w-]+\.wav$/.test(file)) return null
    try {
      return readFileSync(join(dir, file))
    } catch {
      return null
    }
  }

  noteDevice(): string { return this.deps.noteDevice?.() ?? '' }

  async noteAudioForDevice(file: string, localOnly = false): Promise<Buffer | null> {
    if (!/^[\w-]+\.wav$/.test(file) || file.length > 120) return null
    // A live note still being spoken: its saved copy comes when it is done (an older phone fetches at once).
    const pending = this.speaking.get(file)
    if (pending !== undefined) await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 150_000))])
    const local = this.noteAudio(file)
    if (local !== null || localOnly || this.deps.remoteNoteAudio === undefined) return local
    return this.deps.remoteNoteAudio(file)
  }

  async speak(text: string): Promise<VoiceResult<{ data: string }>> {
    if (!this.anyKey()) return { ok: false, error: 'Add a Gemini key in Settings to talk.' }
    try {
      const pcm = await speakText(this.gemini(), text, this.deps.settings.get().voiceName || 'Kore', this.choice)
      return { ok: true, data: pcm.toString('base64') }
    } catch (error) {
      return { ok: false, error: explain(error) }
    }
  }

  /**
   * A paired device with no Google key asks for a call: a one-use Live token from this computer's key, locked to
   * the Live model this key can reach. The key itself never leaves; the token cannot start a second call.
   */
  async liveToken(): Promise<LiveTokenResult> {
    if (this.key() === null) {
      return { ok: false, needsKey: true, error: 'Calls use the Google (Gemini) key on your computer. Add one there in Settings, Voice.' }
    }
    try {
      if (!this.checked) await this.check()
      const { token, expiresAt } = await mintLiveToken(this.gemini(), this.choice.live, this.now())
      return { ok: true, token, url: LIVE_TOKEN_URL, model: this.choice.live, voice: this.deps.settings.get().voiceName || 'Kore', expiresAt }
    } catch (error) {
      return { ok: false, needsKey: false, error: explain(error) }
    }
  }

  /** A call a paired device held with this agent: one compact call row in this chat, like a call held here. */
  async callSave(call: DeviceCall): Promise<{ itemId: string } | null> {
    if (call.lines.length === 0) return null
    const lines = call.lines.map((line, index) => ({ id: `d${index}`, who: line.who, text: line.text, at: line.at }))
    // The turns were written as they happened (callTurn): the final record finishes THAT row, it never adds a second one.
    const existing = call.session === undefined ? undefined : await this.liveRow(call.session)
    const row = await this.deps.store.upsert('chat_item', {
      ...(existing === undefined ? {} : { id: existing.id }),
      kind: 'call',
      text: callText(lines.length, call.durationMs, call.source === 'live'),
      createdAt: call.startedAt,
      meta: JSON.stringify({
        durationMs: call.durationMs,
        endedAt: call.startedAt + call.durationMs,
        lines: lines.map((line) => ({ who: line.who, text: line.text, at: line.at })),
        // Kept by index so a turn that arrives after the final record still lands on its own line.
        turns: Object.fromEntries(lines.map((line, index) => [String(index), { who: line.who, text: line.text, at: line.at }])),
        visuals: 0,
        handoffs: call.handoffs?.length ?? 0,
        device: true,
        ...(call.source === 'live' ? { source: 'live' } : {}),
        ...(call.session === undefined ? {} : { session: call.session }),
        ...(call.handoffs === undefined ? {} : { handoffList: call.handoffs.map((h) => ({ request: h.request, ...(h.spoken === undefined ? {} : { spoken: h.spoken }), at: h.at })) }),
      }),
    })
    return { itemId: row.id }
  }

  /** One call row per Live session: turns for the same session are merged one at a time, so two arriving together never make two rows. */
  private readonly liveRows = new Map<string, string>()
  private liveChain: Promise<unknown> = Promise.resolve()

  private async liveRow(session: string): Promise<{ id: string; meta: string } | undefined> {
    const known = this.liveRows.get(session)
    const all = await listWhere(this.deps.store, 'chat_item', { kind: 'call', newestFirst: true, limit: 60 })
    const found = all.find((row) => (known !== undefined ? row.id === known : sessionOf(row) === session))
    if (found !== undefined) this.liveRows.set(session, found.id)
    return found === undefined ? undefined : { id: found.id, meta: found.meta }
  }

  /** A turn of a paired device's Live call, into the main chat as it happens: one collapsed call row per session, fully readable by the main agent. */
  callTurn(turn: LiveTurn): Promise<{ itemId: string } | null> {
    const run = this.liveChain.then(async () => {
      const existing = await this.liveRow(turn.session)
      const meta = mergeTurn(existing?.meta ?? '{}', turn)
      const lines = (meta['lines'] as unknown[]).length
      const row = await this.deps.store.upsert('chat_item', {
        ...(existing === undefined ? {} : { id: existing.id }),
        kind: 'call',
        text: callText(lines, Number(meta['durationMs']), true),
        createdAt: turn.startedAt,
        meta: JSON.stringify(meta),
      })
      this.liveRows.set(turn.session, row.id)
      return { itemId: row.id }
    })
    this.liveChain = run.catch(() => undefined)
    return run
  }

  // ---- the live call ---------------------------------------------------------------------

  get inCall(): boolean {
    return this.call !== null
  }

  async callStart(): Promise<{ ok: boolean; message: string }> {
    const key = this.key()
    if (key === null) return { ok: false, message: 'Add a Gemini key in Settings to talk.' }
    if (this.call !== null) return { ok: true, message: 'Already on a call.' }
    this.visuals = []
    this.handoffs = 0

    const tools = voiceTools({
      store: this.deps.store,
      handToAgent: (brief) => this.handToAgent(brief),
      show: (visual) => this.show(visual),
    })
    const session = new LiveSession({
      url: LIVE_URL,
      key,
      model: this.choice.live,
      voice: this.deps.settings.get().voiceName || 'Kore',
      systemPrompt: await this.callPrompt(),
      tools: tools.map((tool) => tool.spec),
      socket: this.deps.socket ?? nodeSocket,
      emit: (event) => {
        if (event.type === 'caption' && this.call === session) this.callRec?.words(callTranscript(session.lines))
        this.deps.emit(event)
      },
      runTool: async (name, args) => {
        const tool = tools.find((item) => item.spec.name === name)
        if (tool === undefined) return `There is no tool called ${name} on this call.`
        return tool.run(args, quietContext())
      },
      now: this.now,
    })
    this.call = session
    try {
      await session.start()
      try {
        this.callRec = this.deps.recordings?.begin({ source: 'call', chat: null, target: 'a voice call' }) ?? null
      } catch {
        this.callRec = null
      }
      return { ok: true, message: 'Connected.' }
    } catch (error) {
      this.call = null
      return { ok: false, message: error instanceof Error ? error.message : 'Could not connect the call.' }
    }
  }

  callAudio(pcm: Buffer): void {
    if (pcm.length > MAX_CHUNK_BYTES) return
    this.call?.audio(pcm)
    if (this.call !== null) this.callRec?.audio(pcm)
  }

  // ---- a linked device's microphone, kept here as it records -----------------------------------

  recordStart(info: { chat?: string | null }): string | null {
    try {
      return this.deps.recordings?.begin({ source: 'linked', chat: info.chat ?? null, target: 'this app' }).id ?? null
    } catch {
      return null
    }
  }

  recordChunk(id: string, pcm: Buffer): void {
    this.deps.recordings?.open(id)?.audio(pcm)
  }

  async recordEnd(id: string, outcome: { text?: string; error?: string; cancelled?: boolean }): Promise<void> {
    const rec = this.deps.recordings?.open(id)
    if (rec === null || rec === undefined) return
    if (outcome.cancelled === true) {
      await rec.stop('cancelled')
      await rec.failed('Cancelled before the words were final.')
    } else if (typeof outcome.text === 'string') {
      await rec.final(outcome.text)
    } else {
      await rec.failed(outcome.error ?? 'Could not transcribe that.')
    }
  }

  callMute(muted: boolean): void {
    this.call?.mute(muted)
  }

  /**
   * Ends the call and writes its transcript. `droppedChunks` is how many microphone chunks the window's echo gate
   * (renderer/voice/echo-gate.ts) kept back as the agent's own voice; it is recorded with the call.
   */
  async callEnd(droppedChunks = 0): Promise<CallSummary | null> {
    const session = this.call
    if (session === null) return null
    this.call = null
    session.end()
    const lines = session.lines
    const rec = this.callRec
    this.callRec = null
    if (rec !== null) void rec.final(callTranscript(lines))
    const durationMs = Math.max(0, this.now() - session.startedAt)
    const said = lines.filter((line) => line.who !== 'note')
    const row = await this.deps.store.upsert('chat_item', {
      kind: 'call',
      text: callText(said.length, durationMs),
      createdAt: session.startedAt,
      meta: JSON.stringify({
        durationMs,
        endedAt: this.now(),
        lines: lines.map((line) => ({ who: line.who, text: line.text, at: line.at })),
        visuals: this.visuals.length,
        handoffs: this.handoffs,
        // What the two echo belts kept out of this call (5 Dec 2026): his own voice back through the speakers.
        echo: { transcripts: session.echoDropped, chunks: Math.max(0, Math.round(droppedChunks)) },
      }),
    })
    this.deps.emit({ type: 'state', state: 'ended' })
    return { itemId: row.id, durationMs, lines: said.length }
  }

  private async handToAgent(brief: string): Promise<{ queued: boolean }> {
    const queued = this.deps.runner.state().running
    this.handoffs += 1
    this.call?.note(`Started: ${brief.length > 120 ? `${brief.slice(0, 117)}...` : brief}`)
    // Not awaited: the run takes as long as it takes, and the call keeps talking meanwhile.
    void this.deps.runner.send(`From our voice call: ${brief}`, [], 'main', undefined, callVia()).catch(() => undefined)
    return { queued }
  }

  private async show(input: Omit<CallVisual, 'id' | 'at'>): Promise<void> {
    const at = this.now()
    const row = await this.deps.store.upsert('chat_item', {
      kind: 'agent',
      text: visualMarkdown(input),
      meta: JSON.stringify({ from: 'call', visual: input }),
    })
    const visual: CallVisual = { ...input, id: row.id, at }
    this.visuals.push(visual)
    this.deps.emit({ type: 'visual', visual })
  }

  /** The main agent's own prompt, the recent chat, and how to behave on a call. */
  async callPrompt(): Promise<string> {
    const { store } = this.deps
    const settings = this.deps.settings.get()
    const [memories, goals, tasks, chat, promptRules] = await Promise.all([
      store.list('memory'),
      store.list('goal'),
      store.list('task'),
      // The recent lines only, by index: never the whole chat table.
      listWhere(store, 'chat_item', { kinds: ['user', 'agent'], newestFirst: true, limit: RECENT_CHAT * 4 }),
      promptRulesFor(store),
    ])
    const recent = recentChat(chat)
    const base = buildSystemPrompt({
      settings,
      now: new Date(this.now()),
      platform: this.deps.platform ?? process.platform,
      memories,
      goals,
      tasks,
      latestUserText: recent.at(-1)?.text ?? '',
      role: 'main',
      promptRules,
      environment: this.deps.environment?.() ?? null,
      ...(this.deps.timeZone === undefined ? {} : { timeZone: this.deps.timeZone }),
    })
    const name = settings.userName.trim() || 'the person'
    const lines = [
      base,
      '',
      '## This is a live voice call',
      callIdentity(settings.agentName, name),
      'Talk like a person on the phone: short sentences, one or two at a time, warm and plain. No markdown, no lists read aloud, no urls spelled out.',
      'On this call you speak and look things up with start_work, show_on_screen, memory_search, memory_get, task_list and now. Every other tool named above you still have: start_work begins the work in your main chat, where they all are.',
      'Real work (research, writing, files, the browser, anything that takes more than a quick answer) goes to start_work with a full brief. Then say in a few words that you are on it ("I\'m on it", "I\'ve started that"), and keep talking. Its result comes back to you; never say it is done before then.',
      'When something is easier to see than hear (steps, options, numbers, a picture, a key fact), call show_on_screen while you talk about it, and say the gist out loud too.',
      'If you need an answer from them, ask one clear question and wait.',
    ]
    if (recent.length > 0) {
      lines.push('', '## The chat just before this call')
      for (const item of recent) lines.push(`${speaker(item, name)}: ${item.text.slice(0, 400)}`)
    }
    return lines.join('\n')
  }
}

/**
 * Who the voice is: the agent itself, by its own name, in the first person (22 Oct 2026: the call spoke of "the agent"
 * as someone else, but it is the same one). The phone says the same (phone voice/CallController.kt systemPrompt).
 */
export function callIdentity(agentName: string, userName: string): string {
  const own = agentName.trim()
  const me = own === '' || own === 'Your agent' ? `${userName}'s agent` : own
  return [
    `You are ${me}, the same one ${userName} types to, now speaking out loud on a live call. Everything above still holds.`,
    'There is only you. Speak in the first person about everything you do: "I\'ll do that", "I\'m on it", "I\'ve started a helper on it", "I\'ll check". Never speak of yourself as someone else, and never say you are passing work on to anyone: your main chat, your project chats and your helpers are simply how you work.',
  ].join(' ')
}

/** Who said a line of the chat, for the call: him, a sender that is not him (a project, a call), or the agent itself. */
function speaker(item: ChatItem, name: string): string {
  if (item.kind !== 'user') return 'You'
  let meta: Record<string, unknown> = {}
  try {
    meta = JSON.parse(item.meta) as Record<string, unknown>
  } catch {
    meta = {}
  }
  const via = viaFromMeta(meta)
  return via === null ? name : senderLine(via)
}

function recentChat(items: ChatItem[]): ChatItem[] {
  return items
    .filter((item) => item.kind === 'user' || item.kind === 'agent')
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-RECENT_CHAT)
}

/** "Call, 3 min" in the chat; the row expands to the full transcript. */
export function callText(lines: number, durationMs: number, live = false): string {
  const minutes = Math.round(durationMs / 60_000)
  const length = minutes < 1 ? `${Math.max(1, Math.round(durationMs / 1000))} s` : `${minutes} min`
  const name = live ? 'Live voice' : 'Call'
  return lines === 0 ? `${name}, ${length}, nothing said` : `${name}, ${length}`
}

/** Tools on a call run without chat activity rows or cards: the call view is where it shows. */
function quietContext(): ToolContext {
  return {
    agentLabel: 'voice',
    activity: async () => 0,
    updateActivity: async () => undefined,
    ask: async () => null,
    approve: async () => false,
    notify: async () => undefined,
    signal: new AbortController().signal,
  }
}

/** Node's own WebSocket (Node 22+, so Electron's main process has it). No dependency needed. */
const nodeSocket: SocketFactory = (url) => {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => SocketLike }).WebSocket
  if (Ctor === undefined) throw new Error('This build has no WebSocket support.')
  return new Ctor(url)
}

