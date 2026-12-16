/**
 * The Gemini REST side of voice: the key check, dictation (one generateContent with the audio) and
 * read-aloud (TTS). Main process only: the key never leaves this file's callers.
 *
 * Model ids drift, so every job has an ordered list and the first one the key can reach wins. The
 * check lists the models the key can see and remembers the best of each list for this session.
 */
import { restUntil, type QuotaKind } from './keyring'
import { LIVE_NOTE_MODELS } from './live-note'

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com'
export const LIVE_URL = `${GEMINI_BASE.replace('https://', 'wss://')}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`

/** Native-audio Live models, newest first. Older 2.0/2.5 live previews are no longer served. */
export const LIVE_MODELS = ['gemini-3.8-live', 'gemini-3.1-flash-live-preview', 'gemini-2.5-flash-native-audio-preview-09-2025']
export const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']
/** Google's speech-to-text model, then strong general models that also read audio (11 Nov 2026). */
export const TRANSCRIBE_MODELS = ['gemini-3.5-transcribe', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash']
/** The model made only for transcribing: custom vocabulary, language codes, code-switching. */
export const SPEECH_MODEL = 'gemini-3.5-transcribe'
/** General models that read audio with a prompt: the fallback when the speech model is out of reach. */
export const TRANSCRIBE_FALLBACKS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash']

export const INPUT_RATE = 16_000
export const OUTPUT_RATE = 24_000
const MAX_TTS_CHARS = 4_000

export interface GeminiDeps {
  key: () => string | null
  fetchImpl?: typeof fetch
  /**
   * Every key a call may use, in order (voice/keyring.ts: the voice key in Settings, then the Vault backups, with the
   * ones resting after a quota left out). Absent: just `key()`.
   */
  keyList?: () => string[]
  /** A key that answered out of quota: it is not tried again until then (ms since epoch). */
  keyExhausted?: (key: string, until: number) => void
  now?: () => number
}

/** The models the check found, so later calls skip ids that would 404. */
export interface ModelChoice {
  live: string
  tts: string
  transcribe: string
  /** Every speech model the key lists, newest first: each has its own quota, so a note can move along them. */
  speech?: string[]
  /** Live models this key lists that read a voice note word for word (live-note.ts), best first. Empty: no live notes. */
  notes?: string[]
}

export const DEFAULT_CHOICE: ModelChoice = {
  live: LIVE_MODELS[0] ?? '',
  tts: TTS_MODELS[0] ?? '',
  transcribe: TRANSCRIBE_MODELS[0] ?? '',
}

export class GeminiError extends Error {
  readonly status: number
  /** Set when this key is out of allowance: 'day' until the daily quota resets, 'minute' for a short wait. */
  readonly quota: QuotaKind | null
  /** What the provider asked us to wait, when it said. */
  readonly retryAfterMs: number | null
  /** Every key this app holds is out of quota: there was nothing left to try. */
  readonly allKeys: boolean
  constructor(status: number, message: string, detail: { quota?: QuotaKind; retryAfterMs?: number; allKeys?: boolean } = {}) {
    super(message)
    this.status = status
    this.quota = detail.quota ?? null
    this.retryAfterMs = detail.retryAfterMs ?? null
    this.allKeys = detail.allKeys === true
  }
}

/** Plain words for a failed call. Never echoes the key or the raw body. */
export function explain(error: unknown): string {
  if (error instanceof GeminiError) {
    if (error.status === 400 && /api key/i.test(error.message)) return 'That Gemini key was not accepted.'
    if (error.status === 401 || error.status === 403) return 'That Gemini key was not accepted.'
    if (error.status === 429) {
      if (error.allKeys) return 'Every Gemini key this app can use is out of quota for now. Add another key in Settings, Voice, or try again later.'
      return 'Gemini says this key is out of quota for now. Try again later.'
    }
    if (error.status === 0) return 'Could not reach Gemini. Check the connection.'
    if (error.status === -1) return error.message === 'cancelled' ? 'Cancelled.' : 'Gemini took too long to answer.'
    if (error.status === 503) return 'Gemini is busy right now. Try again in a moment.'
    return `Gemini could not do that (${error.status}).`
  }
  return 'Could not reach Gemini. Check the connection.'
}

/**
 * Whether a refusal means this key is out of allowance, and for how long. Google's free speech allowance is per day
 * ("limit: 10 requests per day on Free Tier", RESOURCE_EXHAUSTED); a per-minute rate limit clears in a minute.
 */
export function quotaOf(status: number, body: string): { quota: QuotaKind; retryAfterMs: number | null } | null {
  if (status !== 429) return null
  const text = body.toLowerCase()
  // "limit: 10 requests per day on Free Tier" is the daily allowance; a rate limit clears in a minute.
  const quota: QuotaKind = /per day|per-day|requests per day|daily quota|quota per day/.test(text) ? 'day' : 'minute'
  return { quota, retryAfterMs: retryDelayOf(text) }
}

/** What a 429 said to wait: "retryDelay": "33s", or the plain "Please retry in 9h29m19s". */
function retryDelayOf(text: string): number | null {
  const plain = /"retrydelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(text)
  if (plain !== null) return Math.round(Number(plain[1]) * 1000)
  const spelled = /retry in ((?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)/.exec(text)?.[1] ?? ''
  if (spelled === '') return null
  let ms = 0
  for (const match of spelled.matchAll(/(\d+)d|(\d+)h|(\d+)m|(\d+)s/g)) {
    const [days, hours, minutes, seconds] = [match[1], match[2], match[3], match[4]]
    if (days !== undefined) ms += Number(days) * 86_400_000
    if (hours !== undefined) ms += Number(hours) * 3_600_000
    if (minutes !== undefined) ms += Number(minutes) * 60_000
    if (seconds !== undefined) ms += Number(seconds) * 1000
  }
  return ms > 0 ? ms : null
}

/** A refusal as an error that carries whether the key is out of allowance. */
function providerError(status: number, body: string): GeminiError {
  const quota = quotaOf(status, body)
  return new GeminiError(status, errorMessage(body), quota === null ? {} : { quota: quota.quota, ...(quota.retryAfterMs === null ? {} : { retryAfterMs: quota.retryAfterMs }) })
}

/**
 * The keys one request may use, in order. When the voice service supplies a key list (voice/keyring.ts, the main voice
 * key then the Vault backups) that is used as given, resting keys already left out; otherwise the single key.
 */
function keysFor(deps: GeminiDeps): string[] {
  if (deps.keyList !== undefined) {
    return [...new Set((deps.keyList() ?? []).map((key) => key.trim()).filter((key) => key !== ''))]
  }
  const single = deps.key()
  return single === null || single.trim() === '' ? [] : [single.trim()]
}

/**
 * One provider request, tried on each key in turn. A key that answers out of allowance is remembered as resting until
 * its allowance is back, and the SAME request goes to the next key (27 Nov 2026: one exhausted key took every voice
 * note down for the rest of the day). Any other refusal is the answer, so a wrong key is never hidden behind a good one.
 */
async function withKey<T>(deps: GeminiDeps, run: (key: string) => Promise<T>): Promise<T> {
  const keys = keysFor(deps)
  if (keys.length === 0) throw new GeminiError(429, 'every key is out of quota', { allKeys: true })
  let last: GeminiError | null = null
  for (const key of keys) {
    try {
      return await run(key)
    } catch (error) {
      if (!(error instanceof GeminiError) || error.quota === null) throw error
      last = error
      const at = (deps.now ?? Date.now)()
      deps.keyExhausted?.(key, restUntil(error.quota, at, error.retryAfterMs ?? undefined))
    }
  }
  throw new GeminiError(429, last === null ? 'every key is out of quota' : last.message, { allKeys: true })
}

async function post(deps: GeminiDeps, model: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return withKey(deps, (key) => postOn(deps, key, model, body, signal))
}

async function postOn(deps: GeminiDeps, key: string, model: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const fetcher = deps.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetcher(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw new GeminiError(-1, signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'cancelled')
    throw new GeminiError(0, error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable')
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new GeminiError(signal?.aborted === true ? -1 : 0, 'unreachable')
  }
  if (!response.ok) throw providerError(response.status, text)
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new GeminiError(502, 'Unreadable reply')
  }
}

function errorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } }
    const message = parsed.error?.message
    return typeof message === 'string' ? message.slice(0, 200) : 'error'
  } catch {
    return 'error'
  }
}

/** Tries each model in turn; a 404 moves on, anything else stops. */
async function firstThatAnswers<T>(models: string[], run: (model: string) => Promise<T>): Promise<T> {
  let last: unknown = new GeminiError(404, 'No model')
  for (const model of models) {
    try {
      return await run(model)
    } catch (error) {
      last = error
      if (!(error instanceof GeminiError) || error.status !== 404) throw error
    }
  }
  throw last
}

/** Like firstThatAnswers, moving on for each status in `skip`. */
async function eachModel<T>(models: string[], skip: number[], run: (model: string) => Promise<T>): Promise<T> {
  let last: unknown = new GeminiError(404, 'No model')
  for (const model of models) {
    try {
      return await run(model)
    } catch (error) {
      last = error
      if (!(error instanceof GeminiError) || !skip.includes(error.status)) throw error
    }
  }
  throw last
}

function preferring(choice: string, list: string[]): string[] {
  return choice === '' ? list : [choice, ...list.filter((model) => model !== choice)]
}

function version(model: string): number {
  const match = /gemini-(\d+(?:\.\d+)?)/.exec(model)
  return match === null ? 0 : Number(match[1])
}

/** Newest first; a stable model before a preview of the same version. */
function newest(models: string[]): string[] {
  return [...models].sort((a, b) => version(b) - version(a) || Number(/preview|exp/.test(a)) - Number(/preview|exp/.test(b)) || a.localeCompare(b))
}

/**
 * Pick each job's model from what this key actually lists, by what the model does (live audio, speech,
 * text), newest first. New Gemini models are used the day the key can see them; the fixed lists are only
 * the fallback when the key lists nothing that fits.
 */
export function chooseModels(listed: string[]): ModelChoice {
  const live = newest(listed.filter((m) => /live|native-audio/.test(m) && !/tts/.test(m)))
  const tts = newest(listed.filter((m) => /tts/.test(m)))
  const text = newest(listed.filter((m) => /^gemini-[\d.]+-flash(-lite)?(-preview[\w-]*)?$/.test(m)))
  // Transcription gets the model built for speech (11 Nov 2026): a general "lite" model was guessing at his words.
  const speech = newest(listed.filter((m) => /transcribe/.test(m) && !/live/.test(m)))
  const strong = text.find((m) => !/lite/.test(m)) ?? text[0]
  const transcribe = speech[0] ?? strong
  const has = new Set(listed)
  const fallback = (list: string[]): string => list.find((m) => has.has(m)) ?? list[0] ?? ''
  return {
    live: live[0] ?? fallback(LIVE_MODELS),
    tts: tts[0] ?? fallback(TTS_MODELS),
    transcribe: transcribe ?? fallback(TRANSCRIBE_MODELS),
    speech: tts.length > 0 ? tts : TTS_MODELS,
    notes: LIVE_NOTE_MODELS.filter((m) => has.has(m)),
  }
}

/** The check: list the models the key can see (one cheap, real call) and pick the best of each list. */
export async function checkKey(deps: GeminiDeps): Promise<{ ok: boolean; message: string; choice?: ModelChoice }> {
  // Listing the models costs no speech allowance, so the first key that is not resting is enough.
  const key = keysFor(deps)[0]
  if (key === undefined) return { ok: false, message: 'Add a Gemini key first.' }
  const fetcher = deps.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetcher(`${GEMINI_BASE}/v1beta/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': key },
    })
  } catch {
    return { ok: false, message: 'Could not reach Gemini. Check the connection.' }
  }
  if (!response.ok) {
    return { ok: false, message: explain(new GeminiError(response.status, errorMessage(await response.text()))) }
  }
  const body = (await response.json().catch(() => ({}))) as { models?: Array<{ name?: unknown }> }
  const names = new Set(
    (body.models ?? []).flatMap((model) =>
      typeof model.name === 'string' ? [model.name.replace(/^models\//, '')] : [],
    ),
  )
  const choice = chooseModels([...names])
  return { ok: true, message: `That key works. Calls use ${choice.live}.`, choice }
}

/** One entry of GET /v1beta/models, as much of it as dictation needs. */
export interface ListedGeminiModel {
  name?: unknown
  displayName?: unknown
  supportedGenerationMethods?: unknown
}

/** A model the dictation picker may offer: its id and Google's own name for it. */
export interface DictationListed {
  id: string
  label: string
}

const SPEECH_DICTATION = /transcribe|hydrogen/
const GENERAL_DICTATION = /^gemini-\d+(?:\.\d+)?-(?:pro|flash|flash-lite)(?:-preview(?:-[\w-]+)?)?$/
const NOT_DICTATION = /tts|live|image|embedding|robotics|translate|native-audio|customtools/

/**
 * Which listed models can write a dictated take down (9 Dec 2026): ones that answer generateContent and read audio. That
 * is the speech models (`transcribe`, `hydrogen`) and the general Gemini pro / flash / flash-lite models; speech
 * generation, live, image, embedding, robotics and translate models are left out. Speech models come first, then the
 * newest version, a stable model before its preview, pro before flash before flash-lite. The label is Google's own.
 */
export function dictationModelsFrom(listed: ListedGeminiModel[]): DictationListed[] {
  const seen = new Set<string>()
  const out: DictationListed[] = []
  for (const model of listed) {
    if (typeof model.name !== 'string') continue
    const id = model.name.replace(/^models\//, '').trim()
    if (id === '' || seen.has(id)) continue
    const methods = Array.isArray(model.supportedGenerationMethods) ? model.supportedGenerationMethods : null
    if (methods !== null && !methods.includes('generateContent')) continue
    if (NOT_DICTATION.test(id)) continue
    if (!SPEECH_DICTATION.test(id) && !GENERAL_DICTATION.test(id)) continue
    seen.add(id)
    const label = typeof model.displayName === 'string' && model.displayName.trim() !== '' ? model.displayName.trim().slice(0, 80) : id
    out.push({ id, label })
  }
  const speech = (id: string): number => (SPEECH_DICTATION.test(id) ? 0 : 1)
  const preview = (id: string): number => (/preview|exp/.test(id) ? 1 : 0)
  const tier = (id: string): number => (/-pro\b/.test(id) ? 0 : /flash-lite/.test(id) ? 2 : /flash/.test(id) ? 1 : 3)
  return out.sort(
    (a, b) =>
      speech(a.id) - speech(b.id) ||
      version(b.id) - version(a.id) ||
      preview(a.id) - preview(b.id) ||
      tier(a.id) - tier(b.id) ||
      a.id.localeCompare(b.id),
  )
}

/**
 * The dictation models the voice key can see, from Google's own list (GET /v1beta/models). Null when there is no key,
 * Gemini cannot be reached, or the key is refused: the caller falls back to its fixed list.
 */
export async function listDictationModels(deps: GeminiDeps, signal?: AbortSignal): Promise<DictationListed[] | null> {
  const key = keysFor(deps)[0]
  if (key === undefined) return null
  const fetcher = deps.fetchImpl ?? fetch
  try {
    const response = await fetcher(`${GEMINI_BASE}/v1beta/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': key },
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) return null
    const body = (await response.json().catch(() => ({}))) as { models?: unknown }
    if (!Array.isArray(body.models)) return null
    const models = dictationModelsFrom(body.models as ListedGeminiModel[])
    return models.length > 0 ? models : null
  } catch {
    return null
  }
}

function inlineAudio(body: Record<string, unknown>): string | null {
  const candidates = body['candidates']
  if (!Array.isArray(candidates)) return null
  const first = candidates[0] as { content?: { parts?: Array<{ inlineData?: { data?: unknown } }> } } | undefined
  for (const part of first?.content?.parts ?? []) {
    if (typeof part.inlineData?.data === 'string') return part.inlineData.data
  }
  return null
}

function textOf(body: Record<string, unknown>): string {
  const candidates = body['candidates']
  if (!Array.isArray(candidates)) return ''
  const first = candidates[0] as {
    content?: { parts?: Array<{ text?: unknown; audioTranscription?: { text?: unknown } }> }
  } | undefined
  return (first?.content?.parts ?? [])
    .map((part) =>
      // The speech model answers with audioTranscription; a general model answers with text.
      typeof part.text === 'string' ? part.text : typeof part.audioTranscription?.text === 'string' ? `${part.audioTranscription.text}\n` : '',
    )
    .join('')
    .trim()
}

/** Read text aloud. Returns raw 24 kHz PCM16 (a WAV header, when Gemini sends one, is stripped). */
export async function speak(deps: GeminiDeps, text: string, voice: string, choice: ModelChoice): Promise<Buffer> {
  const clean = plainForSpeech(text).slice(0, MAX_TTS_CHARS)
  if (clean === '') throw new GeminiError(400, 'Nothing to read')
  return firstThatAnswers(preferring(choice.tts, TTS_MODELS), async (model) => {
    const body = await post(deps, model, {
      contents: [{ role: 'user', parts: [{ text: clean }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    })
    const data = inlineAudio(body)
    if (data === null) throw new GeminiError(502, 'No audio came back')
    return stripWav(Buffer.from(data, 'base64'))
  })
}

/** Vocal tags such as <short pause> or <laugh>: performed by newer speech models, spoken aloud by older ones. */
export function stripTags(script: string): string {
  return script.replace(/<[a-z][a-z ]{1,24}>/gi, ' ').replace(/\s{2,}/g, ' ').trim()
}

/** A voice note is at most about four minutes: the voice speaks roughly eleven characters a second. */
export const MAX_NOTE_CHARS = 2_800

/**
 * A voice note: the agent's own spoken script, said in `style` (a delivery direction such as "warm, unhurried"
 * that is applied, never spoken). It goes through the Interactions API first, where speech models perform
 * vocal tags and take the style as speech metadata. A model that does not take that request gets the plain
 * script through generateContent, tags stripped, so nothing like "<laugh>" is ever read out.
 * Returns raw 24 kHz mono PCM16.
 */
export async function voiceNoteAudio(
  deps: GeminiDeps,
  script: string,
  voice: string,
  style: string,
  choice: ModelChoice,
): Promise<{ pcm: Buffer; model: string }> {
  const said = script.trim().slice(0, MAX_NOTE_CHARS)
  if (said === '') throw new GeminiError(400, 'Nothing to say')
  if (keysFor(deps).length === 0) throw new GeminiError(401, 'No key')
  // Each speech model has its own daily quota, and each key has its own allowance: a model that is out of quota hands
  // over to the next model, and a key that is out of quota hands the same script to the next key (voice/keyring.ts).
  return eachModel(preferring(choice.tts, choice.speech ?? TTS_MODELS), [404, 429], async (model) =>
    withKey(deps, async (key) => {
      let response: Response | null = null
      try {
        response = await (deps.fetchImpl ?? fetch)(`${GEMINI_BASE}/v1beta/interactions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            model,
            input: [
              {
                type: 'user_input',
                content: [{ type: 'text', text: said, ...(style.trim() === '' ? {} : { annotations: [{ type: 'speech_metadata', style: style.trim().slice(0, 300) }] }) }],
              },
            ],
            response_format: { type: 'audio' },
            generation_config: { speech_config: [{ voice }] },
          }),
          signal: AbortSignal.timeout(240_000),
        })
      } catch {
        response = null
      }
      if (response !== null && response.ok) {
        const body = (await response.json().catch(() => ({}))) as { steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: string }> }> }
        const audio = (body.steps ?? [])
          .filter((step) => step.type === 'model_output')
          .flatMap((step) => step.content ?? [])
          .filter((part) => part.type === 'audio' && typeof part.data === 'string')
          .pop()
        if (audio?.data !== undefined) return { pcm: stripWav(Buffer.from(audio.data, 'base64')), model }
      }
      if (response !== null && (response.status === 401 || response.status === 403 || response.status === 429)) {
        throw providerError(response.status, await response.text().catch(() => ''))
      }
      // This model does not take the Interactions request: the plain script, with no tags to read out.
      const body = await postOn(deps, key, model, {
        contents: [{ role: 'user', parts: [{ text: stripTags(said) }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      })
      const data = inlineAudio(body)
      if (data === null) throw new GeminiError(502, 'No audio came back')
      return { pcm: stripWav(Buffer.from(data, 'base64')), model }
    }),
  )
}

/** 24 kHz mono PCM16 in a WAV container, which every player opens. */
export function wavOf(pcm: Buffer, rate = OUTPUT_RATE): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/**
 * Dictation: the whole recording in one call, word for word (11 Nov 2026).
 *
 * The speech model Google made for this (gemini-3.5-transcribe) is asked first, through the Interactions API, with two
 * things the plain generateContent prompt could never carry: the languages he actually speaks (English and isiZulu in
 * the same sentence, which it switches through by itself) and a custom vocabulary of his people and projects, which
 * biases the recogniser towards those spellings instead of making it guess. A general model reading the audio with a
 * prompt is only the fallback, and it now gets the strong one rather than a "lite" model.
 *
 * `signal` bounds it: a call that never answers must never leave a dictation waiting.
 */
export async function transcribe(
  deps: GeminiDeps,
  pcm: Buffer,
  choice: ModelChoice,
  options: { names?: string[]; languageCodes?: string[]; mode?: 'verbatim' | 'smart'; signal?: AbortSignal; model?: string } = {},
): Promise<string> {
  if (pcm.length === 0) return ''
  const wav = wavFromPcm(pcm, INPUT_RATE)
  // The whole recording goes in ONE request (19 Nov 2026): inline up to the limit, else uploaded once and read by reference.
  let uploaded: { uri: string; name: string } | null = null
  if (wav.length > INLINE_MAX_WAV_BYTES) uploaded = await uploadAudio(deps, wav, options.signal)
  try {
    return await transcribeRecording(deps, wav, uploaded, choice, options)
  } finally {
    if (uploaded !== null) void deleteFile(deps, uploaded.name)
  }
}

async function transcribeRecording(
  deps: GeminiDeps,
  wav: Buffer,
  uploaded: { uri: string; name: string } | null,
  choice: ModelChoice,
  options: { names?: string[]; languageCodes?: string[]; mode?: 'verbatim' | 'smart'; signal?: AbortSignal; model?: string },
): Promise<string> {
  const vocabulary = cleanTerms(options.names ?? [])
  const languageCodes = (options.languageCodes ?? []).map((code) => code.trim()).filter((code) => code !== '').slice(0, 6)
  // 1. The speech model, when the key can see it: languages, vocabulary and the mode go in the request itself.
  // A model chosen in settings (`options.model`): a speech model leads the speech list; any other model skips it and reads the
  // file with the prompt below (the same one pass, with the same names and languages).
  const chosen = (options.model ?? '').trim()
  const speechModels = chosen !== '' && !/transcribe/.test(chosen) ? [] : preferring(chosen !== '' ? chosen : choice.transcribe, TRANSCRIBE_MODELS).filter((model) => /transcribe/.test(model) && !/live/.test(model))
  for (const model of speechModels) {
    try {
      const text = await transcribeWithSpeechModel(deps, model, uploaded === null ? wav.toString('base64') : '', {
        ...(uploaded === null ? {} : { fileUri: uploaded.uri }),
        languageCodes,
        vocabulary,
        mode: options.mode ?? 'verbatim',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (text !== '') return text
    } catch (error) {
      // Cancelled or out of time: nothing else is worth trying. Any other trouble (missing model, quota, a busy
      // service, a shape it did not like): the general model below still gets the same audio and the same names.
      if (options.signal?.aborted === true) throw error
    }
  }
  // 2. A strong general model reading the audio, told what he says and how his names are spelled.
  const names = vocabulary.slice(0, 100)
  const hint =
    (names.length === 0 ? '' : ` Names the speaker may say, spelled as they should be written: ${names.join(', ')}. Use this list only to spell a name that is clearly spoken; never write a name that is not said.`) +
    (languageCodes.length === 0 ? '' : ` He speaks ${languageCodes.join(', ')}, often mixing languages inside one sentence (English and isiZulu especially). Write exactly what was said, each word in the language he said it in; never translate and never leave a language out.`) +
    ' Write nothing for silence, breathing or noise.'
  const chosenGeneral = chosen !== '' && !/transcribe/.test(chosen) ? chosen : ''
  const general = preferring(chosenGeneral !== '' ? chosenGeneral : choice.transcribe, [...TRANSCRIBE_FALLBACKS, ...TRANSCRIBE_MODELS]).filter((model) => !/transcribe/.test(model))
  let speechTried = false
  try {
    if (chosenGeneral !== '') {
      try {
        return await generalPass([chosenGeneral])
      } catch (error) {
        if (options.signal?.aborted === true || !(error instanceof GeminiError) || ![404, 429, 503].includes(error.status)) throw error
        // A chosen model this key cannot use (a 404: never served to it, or retired since it was listed): the speech model
        // gets the same audio, rather than the dictation failing (9 Dec 2026). Quota or busy: the next general model.
        if (error.status === 404) {
          speechTried = true
          const text = await speechFallback()
          if (text !== null) return text
        }
      }
    }
    return await generalPass(general.filter((model) => model !== chosenGeneral))
  } catch (error) {
    // The chosen general model could not (quota, busy): the speech model gets the same audio before giving up.
    if (options.signal?.aborted === true || speechModels.length > 0 || speechTried) throw error
    const text = await speechFallback()
    if (text !== null) return text
    throw error
  }

  /** The speech model (gemini-3.5-transcribe) on the same audio: its words, or null when it had none to give. */
  async function speechFallback(): Promise<string | null> {
    const fallback = TRANSCRIBE_MODELS.filter((model) => /transcribe/.test(model) && !/live/.test(model))
    for (const model of fallback) {
      try {
        const text = await transcribeWithSpeechModel(deps, model, uploaded === null ? wav.toString('base64') : '', { ...(uploaded === null ? {} : { fileUri: uploaded.uri }), languageCodes, vocabulary, mode: options.mode ?? 'verbatim', ...(options.signal === undefined ? {} : { signal: options.signal }) })
        if (text !== '') return text
      } catch (error) {
        if (options.signal?.aborted === true) throw error
        // The next one, then the first error is the answer.
      }
    }
    return null
  }

  function generalPass(models: string[]): Promise<string> {
    return eachModel(models, [404, 429, 503], async (model) => {
    const body = await post(
      deps,
      model,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text:
                  'Transcribe this recording exactly as spoken. Add normal punctuation and capital letters. ' +
                  'Reply with the transcript only. If nobody speaks, reply with nothing.' +
                  hint,
              },
              uploaded === null ? { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } } : { fileData: { mimeType: 'audio/wav', fileUri: uploaded.uri } },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      },
      options.signal,
    )
    return textOf(body)
    })
  }
}

/** A wav bigger than this goes up through the Files API (inline requests are capped at 20 MB in all, base64 included). */
export const INLINE_MAX_WAV_BYTES = 12 * 1024 * 1024

/** Upload a recording (resumable upload, then wait until Google has processed it). Throws a GeminiError. */
async function uploadAudio(deps: GeminiDeps, wav: Buffer, signal?: AbortSignal): Promise<{ uri: string; name: string }> {
  return uploadMedia(deps, wav, 'audio/wav', 'dictation', signal)
}

/** Upload a media file (audio or video) via the Gemini Files API and poll until ACTIVE. Throws a GeminiError. */
export async function uploadMedia(
  deps: GeminiDeps,
  bytes: Buffer,
  mimeType: string,
  displayName: string,
  signal?: AbortSignal,
): Promise<{ uri: string; name: string }> {
  const key = deps.key()
  if (key === null || key.trim() === '') throw new GeminiError(401, 'No key')
  const fetcher = deps.fetchImpl ?? fetch
  const headers = { 'x-goog-api-key': key.trim() }
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (error instanceof GeminiError) throw error
      if (signal?.aborted === true) throw new GeminiError(-1, 'cancelled')
      throw new GeminiError(0, 'unreachable')
    }
  }
  const start = await guard(() =>
    fetcher(`${GEMINI_BASE}/upload/v1beta/files`, {
      method: 'POST',
      headers: {
        ...headers,
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(bytes.length),
        'x-goog-upload-header-content-type': mimeType,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      ...(signal === undefined ? {} : { signal }),
    }),
  )
  const target = start.headers.get('x-goog-upload-url')
  if (!start.ok || target === null) throw new GeminiError(start.ok ? 502 : start.status, 'upload not started')
  const sent = await guard(() =>
    fetcher(target, {
      method: 'POST',
      headers: { 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize', 'content-length': String(bytes.length) },
      body: new Blob([bytes as unknown as BlobPart]),
      ...(signal === undefined ? {} : { signal }),
    }),
  )
  const sentText = await sent.text().catch(() => '')
  if (!sent.ok) throw new GeminiError(sent.status, errorMessage(sentText))
  let file = fileOf(sentText)
  for (let wait = 0; file !== null && file.state === 'PROCESSING' && wait < 60; wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (signal?.aborted === true) throw new GeminiError(-1, 'cancelled')
    const poll = await guard(() => fetcher(`${GEMINI_BASE}/v1beta/${file?.name ?? ''}`, { headers, ...(signal === undefined ? {} : { signal }) }))
    file = fileOf(await poll.text().catch(() => ''))
  }
  if (file === null || file.state === 'FAILED' || file.uri === '') throw new GeminiError(502, 'upload failed')
  return { uri: file.uri, name: file.name }
}

/**
 * Fallback media understanding (video or audio) through the Gemini API when Antigravity (`agy`) is unavailable or
 * rate-limited. Uploads larger files (and all videos) via Files API, then deletes the upload afterwards.
 */
export async function describeMediaWithGemini(
  deps: GeminiDeps,
  bytes: Buffer,
  mimeType: string,
  prompt: string,
  choice: ModelChoice,
  options: { model?: string; signal?: AbortSignal } = {},
): Promise<{ text: string; model: string }> {
  const models = [
    ...(options.model !== undefined && options.model.trim() !== '' && !/transcribe/i.test(options.model) ? [options.model.trim()] : []),
    ...(choice.transcribe && !/transcribe/i.test(choice.transcribe) ? [choice.transcribe] : []),
    'gemini-3.5-flash-lite',
  ].filter((m, idx, arr) => m !== '' && arr.indexOf(m) === idx)
  let uploaded: { uri: string; name: string } | null = null
  const useUpload = mimeType.startsWith('video/') || bytes.length > INLINE_MAX_WAV_BYTES
  if (useUpload) uploaded = await uploadMedia(deps, bytes, mimeType, 'media-describe', options.signal)
  try {
    let usedModel = models[0] ?? 'gemini-3.5-flash-lite'
    const text = await eachModel(models, [404, 429, 503], async (model) => {
      usedModel = model
      const body = await post(
        deps,
        model,
        {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                uploaded === null
                  ? { inlineData: { mimeType, data: bytes.toString('base64') } }
                  : { fileData: { mimeType, fileUri: uploaded.uri } },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        },
        options.signal,
      )
      return textOf(body)
    })
    return { text, model: usedModel }
  } finally {
    if (uploaded !== null) void deleteFile(deps, uploaded.name)
  }
}

function fileOf(text: string): { uri: string; name: string; state: string } | null {
  try {
    const parsed = JSON.parse(text) as { file?: { uri?: unknown; name?: unknown; state?: unknown }; uri?: unknown; name?: unknown; state?: unknown }
    const f = parsed.file ?? parsed
    if (typeof f.uri !== 'string' || typeof f.name !== 'string') return null
    return { uri: f.uri, name: f.name, state: typeof f.state === 'string' ? f.state : 'ACTIVE' }
  } catch {
    return null
  }
}

async function deleteFile(deps: GeminiDeps, name: string): Promise<void> {
  try {
    const key = deps.key()
    if (key === null) return
    await (deps.fetchImpl ?? fetch)(`${GEMINI_BASE}/v1beta/${name}`, { method: 'DELETE', headers: { 'x-goog-api-key': key.trim() } })
  } catch {
    // Google drops uploads after 48 hours anyway.
  }
}

/** The Interactions API: the speech-to-text model, with its own transcription settings. */
export const INTERACTIONS_URL = `${GEMINI_BASE}/v1beta/interactions`

/** What the speech model can be told about this recording. */
export interface SpeechRequest {
  languageCodes?: string[]
  vocabulary?: string[]
  mode?: 'verbatim' | 'smart'
  signal?: AbortSignal
  /** The recording as an uploaded file (Files API) instead of inline bytes, for one too long to go inline. */
  fileUri?: string
}

/** The request body for one transcription (exported so a test can pin its shape). */
export function speechBody(model: string, wavBase64: string, options: SpeechRequest = {}): Record<string, unknown> {
  const config: Record<string, unknown> = { mode: options.mode ?? 'verbatim' }
  const codes = (options.languageCodes ?? []).filter((code) => code.trim() !== '')
  if (codes.length > 0) config['language_codes'] = codes
  const vocabulary = cleanTerms(options.vocabulary ?? [])
  if (vocabulary.length > 0) config['custom_vocabulary'] = vocabulary
  return {
    model: `models/${model}`,
    input: [{ type: 'user_input', content: [options.fileUri !== undefined ? { type: 'audio', uri: options.fileUri, mime_type: 'audio/wav' } : { type: 'audio', data: wavBase64, mime_type: 'audio/wav' }] }],
    generation_config: { transcription_config: config },
  }
}

/** The transcript out of an Interactions reply, whichever shape it uses. */
export function speechTextOf(body: Record<string, unknown>): string {
  const direct = body['output_text']
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const steps = body['steps']
  if (!Array.isArray(steps)) return ''
  const parts: string[] = []
  for (const step of steps as Array<Record<string, unknown>>) {
    if (typeof step['type'] === 'string' && step['type'] !== 'model_output') continue
    const content = step['content']
    if (!Array.isArray(content)) continue
    for (const part of content as Array<Record<string, unknown>>) {
      const text = part['text']
      if (typeof text === 'string') parts.push(text)
      const spoken = part['audioTranscription'] as { text?: unknown } | undefined
      if (typeof spoken?.text === 'string') parts.push(spoken.text)
    }
  }
  return parts.join('').trim()
}

/** One call to the speech model. Throws a GeminiError like `post` does, so the caller can fall back. */
async function transcribeWithSpeechModel(
  deps: GeminiDeps,
  model: string,
  wavBase64: string,
  options: SpeechRequest,
): Promise<string> {
  const key = deps.key()
  if (key === null || key.trim() === '') throw new GeminiError(401, 'No key')
  const fetcher = deps.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetcher(INTERACTIONS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key.trim() },
      body: JSON.stringify(speechBody(model, wavBase64, options)),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw new GeminiError(-1, 'cancelled')
    throw new GeminiError(0, error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable')
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new GeminiError(options.signal?.aborted === true ? -1 : 0, 'unreachable')
  }
  if (!response.ok) throw new GeminiError(response.status, errorMessage(text))
  try {
    return speechTextOf(JSON.parse(text) as Record<string, unknown>)
  } catch {
    throw new GeminiError(502, 'Unreadable reply')
  }
}

/** Vocabulary terms as the speech model wants them: distinct, trimmed, at most 100, in the order given. */
export function cleanTerms(terms: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of terms) {
    const term = raw.replace(/\s+/g, ' ').trim()
    if (term.length < 2 || term.length > 60) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
    if (out.length >= 100) break
  }
  return out
}

/** Markdown out, so the voice does not read asterisks and link targets. */
export function plainForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function wavFromPcm(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** Some TTS models answer with a WAV file, some with bare L16. The renderer wants bare PCM. */
export function stripWav(bytes: Buffer): Buffer {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF') return bytes
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (id === 'data') return bytes.subarray(offset + 8, Math.min(bytes.length, offset + 8 + size))
    offset += 8 + size
  }
  return bytes.subarray(44)
}

/**
 * Where a device with no key of its own opens a Live call: the constrained endpoint takes a short-lived token
 * (`access_token=`) instead of the key. Verified against Google 22 Oct 2026: the plain endpoint refuses tokens.
 */
export const LIVE_TOKEN_URL = `${LIVE_URL}Constrained`

/** A token lasts this long; Google resumes a call on the same token within it. */
export const LIVE_TOKEN_TTL_MS = 30 * 60_000
/** And a new call must start within this. */
export const LIVE_TOKEN_START_MS = 2 * 60_000

/**
 * A one-use Gemini Live token (auth_tokens, uses 1), locked to `model`, for a paired device that has no key of its
 * own. The key stays here; the token cannot list models, call any other API, or start a second call. Only the model
 * is locked (fieldMask): the device's setup (tools, system instruction, voice, transcripts) still applies.
 */
export async function mintLiveToken(
  deps: GeminiDeps,
  model: string,
  now: number,
): Promise<{ token: string; expiresAt: number }> {
  const key = deps.key()
  if (key === null || key.trim() === '') throw new GeminiError(401, 'no key')
  const fetcher = deps.fetchImpl ?? fetch
  const expiresAt = now + LIVE_TOKEN_TTL_MS
  let response: Response
  try {
    response = await fetcher(`${GEMINI_BASE}/v1beta/auth_tokens`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key.trim(), 'content-type': 'application/json' },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(expiresAt).toISOString(),
        newSessionExpireTime: new Date(now + LIVE_TOKEN_START_MS).toISOString(),
        bidiGenerateContentSetup: { model: model.startsWith('models/') ? model : `models/${model}` },
        // Lock ONLY the model. With no field mask Google takes the whole setup from this token and ignores the
        // device's own (its tools, system instruction, voice and transcripts): a linked phone's call then had no
        // delegate tool and answered "I can't send that, do it yourself" (22 Oct 2026, verified on the real API).
        fieldMask: 'model',
      }),
    })
  } catch {
    throw new GeminiError(0, 'network')
  }
  if (!response.ok) throw new GeminiError(response.status, errorMessage(await response.text()))
  const body = (await response.json().catch(() => ({}))) as { name?: unknown }
  if (typeof body.name !== 'string' || body.name === '') throw new GeminiError(502, 'no token')
  return { token: body.name, expiresAt }
}
