/**
 * Groq Whisper first, Gemini when it is garbled (9 Dec 2026).
 *
 * Groq's whisper-large-v3-turbo wrote a 13 s clip in about 0.7 s and matched Gemini word for word, so every transcription
 * (message box mic, dictation shortcut, recordings, a linked phone's audio: they all share VoiceService.transcribe) asks
 * Groq first when the person has a Groq key of their own. The key is never part of the app: it is read at runtime from
 * the person's Vault (or the GROQ_API_KEY of the environment on a headless node). No key, or Groq failing for any
 * reason, quietly means Gemini, as before.
 *
 * Whisper is shaky on isiZulu and on speech that mixes languages, and it does not know it: it writes plausible nonsense.
 * Its verbose_json answer carries the signals that tell, and `garbledReason` reads them. When it trips, the WHOLE audio
 * goes to the Gemini dictation model instead.
 */
import { wavFromPcm, INPUT_RATE } from './gemini'

export const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
export const GROQ_DEFAULT_MODEL = 'whisper-large-v3-turbo'

/** Thresholds of the garble check (Ayanda's spec, 9 Dec 2026). */
export const GARBLE = {
  meanAvgLogprobBelow: -0.8,
  compressionRatioAbove: 2.4,
  noSpeechProbAbove: 0.6,
} as const

/** A Groq call has this long before Gemini takes over; a recording is short and Groq answers in about a second. */
export const GROQ_TIMEOUT_MS = 20_000

/** Groq's file upload limit on the free tier is 25 MB; a wav of 16 kHz mono PCM16 is 32 KB a second. */
const GROQ_MAX_WAV_BYTES = 24 * 1024 * 1024

export interface GroqSegment {
  avg_logprob?: number
  compression_ratio?: number
  no_speech_prob?: number
  text?: string
}

export interface GroqResult {
  text: string
  /** Whisper's own name or code for the language it heard: "english" or "en". */
  language: string
  segments: GroqSegment[]
}

export type TranscriptionPath = 'groq' | 'gemini-garbled' | 'gemini-groq-failed' | 'gemini-no-groq-key' | 'gemini-chosen'

export class GroqError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'GroqError'
    this.status = status
  }
}

export interface GroqDeps {
  /** The person's own Groq key, read when needed and never kept. Null when there is none. */
  key: () => string | null
  fetchImpl?: typeof fetch
}

function isEnglish(language: string): boolean {
  const value = language.trim().toLowerCase()
  return value === 'en' || value === 'english'
}

/**
 * Why a Groq result cannot be trusted, or null when it can. Garbled when: the text is empty; the mean avg_logprob of the
 * segments is below -0.8; any segment has a compression_ratio above 2.4 (a loop of repeated words); any segment with
 * words has a no_speech_prob above 0.6; or the language heard is not English (isiZulu and mixed speech).
 */
export function garbledReason(result: GroqResult): string | null {
  if (result.text.trim() === '') return 'empty text'
  if (!isEnglish(result.language)) return `language ${result.language.trim() === '' ? 'unknown' : result.language.trim()}`
  const logprobs = result.segments.map((segment) => segment.avg_logprob).filter((value): value is number => typeof value === 'number')
  if (logprobs.length > 0) {
    const mean = logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length
    if (mean < GARBLE.meanAvgLogprobBelow) return `mean avg_logprob ${mean.toFixed(2)}`
  }
  for (const segment of result.segments) {
    if (typeof segment.compression_ratio === 'number' && segment.compression_ratio > GARBLE.compressionRatioAbove) {
      return `compression_ratio ${segment.compression_ratio.toFixed(2)}`
    }
    if (typeof segment.no_speech_prob === 'number' && segment.no_speech_prob > GARBLE.noSpeechProbAbove && (segment.text ?? '').trim() !== '') {
      return `no_speech_prob ${segment.no_speech_prob.toFixed(2)}`
    }
  }
  return null
}

/** One recording through Groq: whole audio, verbose_json, no language given so Whisper detects it. Throws a GroqError. */
export async function transcribeWithGroq(
  deps: GroqDeps,
  pcm: Buffer,
  options: { model?: string; names?: string[]; signal?: AbortSignal } = {},
): Promise<GroqResult> {
  const key = deps.key()
  if (key === null || key.trim() === '') throw new GroqError(401, 'No Groq key')
  const wav = wavFromPcm(pcm, INPUT_RATE)
  if (wav.length > GROQ_MAX_WAV_BYTES) throw new GroqError(413, 'Too long for one Groq request')
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav')
  form.append('model', (options.model ?? '').trim() || GROQ_DEFAULT_MODEL)
  form.append('response_format', 'verbose_json')
  form.append('temperature', '0')
  // Names he uses, spelled as they should be written, bias the spelling (Whisper's prompt); never a language.
  const names = (options.names ?? []).map((name) => name.trim()).filter((name) => name !== '').join(', ').slice(0, 600)
  if (names !== '') form.append('prompt', names)
  const fetcher = deps.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetcher(GROQ_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.trim()}` },
      body: form,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch {
    throw new GroqError(options.signal?.aborted === true ? -1 : 0, options.signal?.aborted === true ? 'cancelled' : 'unreachable')
  }
  if (!response.ok) throw new GroqError(response.status, `Groq answered ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new GroqError(502, 'Groq sent something unreadable')
  }
  const object = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const segments = Array.isArray(object['segments']) ? (object['segments'] as unknown[]).filter((item): item is GroqSegment => typeof item === 'object' && item !== null) : []
  return {
    text: typeof object['text'] === 'string' ? object['text'].trim() : '',
    language: typeof object['language'] === 'string' ? object['language'] : '',
    segments,
  }
}

export interface RouterDeps extends GroqDeps {
  /** Groq first (true) or Gemini only (false): Settings > Voice > Transcription. */
  provider: 'groq' | 'gemini'
  model?: string
  names?: string[]
  /** The caller's own cancel or deadline: when it fires, nothing more is tried. */
  signal?: AbortSignal
  /** The Gemini dictation model over the whole audio, as before. */
  gemini: () => Promise<string>
  /** One log line: which path was used. Never audio, never a key. */
  log?: (message: string, fields: Record<string, unknown>) => void
}

/**
 * The router every transcription goes through. Returns the text and the path it came from.
 * Groq is only asked when the person chose it and has a key; a Groq error or a garbled result sends the whole audio to Gemini.
 */
export async function routeTranscription(deps: RouterDeps, pcm: Buffer): Promise<{ text: string; path: TranscriptionPath }> {
  const log = (path: TranscriptionPath, fields: Record<string, unknown> = {}): void => deps.log?.('Transcription path', { path, bytes: pcm.length, ...fields })
  if (deps.provider !== 'groq') {
    log('gemini-chosen')
    return { text: await deps.gemini(), path: 'gemini-chosen' }
  }
  const key = deps.key()
  if (key === null || key.trim() === '') {
    log('gemini-no-groq-key')
    return { text: await deps.gemini(), path: 'gemini-no-groq-key' }
  }
  const started = Date.now()
  let result: GroqResult | null = null
  try {
    const timeout = AbortSignal.timeout(GROQ_TIMEOUT_MS)
    const signal = deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout])
    result = await transcribeWithGroq(deps, pcm, {
      ...(deps.model === undefined ? {} : { model: deps.model }),
      ...(deps.names === undefined ? {} : { names: deps.names }),
      signal,
    })
  } catch (error) {
    // The caller gave up: no Gemini call on top of it.
    if (deps.signal?.aborted === true) throw error
    log('gemini-groq-failed', { ms: Date.now() - started, status: error instanceof GroqError ? error.status : 'error' })
    return { text: await deps.gemini(), path: 'gemini-groq-failed' }
  }
  const seconds = pcm.length / (INPUT_RATE * 2)
  const reason = garbledReason(result) ?? (seconds >= 20 && result.text.split(/\s+/).length < seconds / 6 ? 'unexpectedly short for audio duration' : null)
  if (reason === null) {
    log('groq', { ms: Date.now() - started })
    return { text: result.text, path: 'groq' }
  }
  log('gemini-garbled', { ms: Date.now() - started, reason })
  return { text: await deps.gemini(), path: 'gemini-garbled' }
}
