/**
 * Smart transcription router: Groq Whisper first (fast), Gemini AI Pro via Antigravity (`agy`) or
 * Gemini API when the result is garbled, non-English, or long (> 60 s).
 *
 * Every transcription (message box mic, dictation shortcut, recordings, a linked phone's audio:
 * they all share VoiceService.transcribe) goes through `routeTranscription`.
 *
 * Default (`transcriptionProvider = 'groq'`):
 *  - Audio > 60 s: routes to Antigravity (`gemini-4-hydrogen-medium`) when signed in and not rate-limited.
 *  - Audio <= 60 s: tries Groq Whisper first; if garbled, non-English, looping, or Groq fails / no Groq key,
 *    re-transcribes with Antigravity (falling back to Gemini API when Antigravity is unavailable or rate-limited).
 *
 * Direct Antigravity (`transcriptionProvider = 'antigravity'`):
 *  - Uses Antigravity directly; falls back to Gemini API or Groq if rate-limited or unavailable.
 *
 * Direct Gemini (`transcriptionProvider = 'gemini'`):
 *  - Uses Gemini API only.
 */
import { unusableTranscript } from '../dictation/failure'
import { editDistance } from '@agent/core'

import { soundKey, soundsLike } from '../dictation/respell'
import { AntigravityError } from './antigravity'
import { wavFromPcm, INPUT_RATE } from './gemini'

export const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
export const GROQ_DEFAULT_MODEL = 'whisper-large-v3-turbo'

/** Audio longer than this routes straight to Gemini AI Pro (Antigravity) in smart routing mode. */
export const LONG_AUDIO_SECONDS = 60

/** Thresholds of the garble check (Ayanda's spec, 9 Dec 2026, extended 16 Dec 2026). */
export const GARBLE = {
  meanAvgLogprobBelow: -0.8,
  segmentAvgLogprobBelow: -0.9,
  compressionRatioAbove: 2.4,
  noSpeechProbAbove: 0.6,
} as const

/** A Groq call has this long before fallback takes over; a recording is short and Groq answers in about a second. */
export const GROQ_TIMEOUT_MS = 20_000

/** Groq's file upload limit on the free tier is 25 MB; a wav of 16 kHz mono PCM16 is 32 KB a second. */
const GROQ_MAX_WAV_BYTES = 24 * 1024 * 1024

/** Non-Latin scripts that Whisper hallucinates when it fails on accented or code-switched speech. */
const NON_LATIN_SCRIPT = /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/

/** Same 1-to-3-word phrase repeated 4+ times in a row (classic Whisper hallucination loop). */
const REPETITION_LOOP = /\b([a-z0-9']+(?:\s+[a-z0-9']+){0,2})(?:[\s,.;:!?]+\1){3,}\b/i

/** Unambiguous isiZulu / Nguni / South African non-English words or Whisper-garbled forms. */
const NON_ENGLISH_WORDS =
  /\b(ngicela|ngiyabonga|ngikhuluma|uyangizwa|ngizwa|gizwa|sawubona|yebo|kanjani|kunjani|ngifuna|ngiyazi|uyazi|sizokwenza|khona|manje|kakhulu|kancane|futhi|kodwa|ngoba|ukuze|ukuthi|phela|wena|mina|thina|yini|mfowethu|mzala|eish|hawu|hayi|bheka|hamba|woza|tshela|ukubuza|isizulu|izulu|kugrok|kugroq)\b/i

/** Unambiguous Nguni stem prefixes (zero English false positives). */
const NGUNI_STEMS = /(?:^|\s)(?:ng[aeiou][a-z]{2,}|uyang[a-z]{2,}|ngiy[a-z]{2,}|sizok[a-z]{2,}|bazok[a-z]{2,}|ukub[a-z]{2,}|ukukh[a-z]{2,}|ukw[a-z]{3,})\b/i

/** Well-known Whisper boilerplate hallucinations on silence or non-English audio. */
const WHISPER_BOILERPLATE = /^(?:thank you(?: for watching)?|thanks for watching|subtitles by\b.*|amara\.org|mbc news)[.!?\s]*$/i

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

export type TranscriptionPath =
  | 'groq'
  | 'gemini-garbled'
  | 'gemini-groq-failed'
  | 'gemini-no-groq-key'
  | 'gemini-chosen'
  | 'antigravity-chosen'
  | 'antigravity-garbled'
  | 'antigravity-long'
  | 'antigravity-groq-failed'
  | 'antigravity-no-groq-key'
  | 'gemini-antigravity-fallback'
  | 'groq-antigravity-fallback'
  | 'groq-gemini-fallback'
  | 'groq-garbled-fallback'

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
 * Why a Groq result cannot be trusted, or null when it can. Garbled when:
 * - the text is empty;
 * - the language heard is not English (isiZulu and mixed speech);
 * - the mean avg_logprob of the segments is below -0.8, or any multi-word segment is below -0.9;
 * - any segment has a compression_ratio above 2.4 (a loop of repeated words);
 * - any segment with words has a no_speech_prob above 0.6;
 * - the text contains non-Latin script, a 4x phrase repetition loop, isiZulu/Nguni words or stems,
 *   a trailing dangling comma fragment, or low-confidence Whisper boilerplate.
 */
export function garbledReason(result: GroqResult): string | null {
  const text = result.text.trim()
  if (text === '') return 'empty text'
  if (!isEnglish(result.language)) return `language ${result.language.trim() === '' ? 'unknown' : result.language.trim()}`
  const logprobs = result.segments.map((segment) => segment.avg_logprob).filter((value): value is number => typeof value === 'number')
  let meanLogprob: number | null = null
  if (logprobs.length > 0) {
    meanLogprob = logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length
    if (meanLogprob < GARBLE.meanAvgLogprobBelow) return `mean avg_logprob ${meanLogprob.toFixed(2)}`
  }
  for (const segment of result.segments) {
    if (typeof segment.compression_ratio === 'number' && segment.compression_ratio > GARBLE.compressionRatioAbove) {
      return `compression_ratio ${segment.compression_ratio.toFixed(2)}`
    }
    if (typeof segment.no_speech_prob === 'number' && segment.no_speech_prob > GARBLE.noSpeechProbAbove && (segment.text ?? '').trim() !== '') {
      return `no_speech_prob ${segment.no_speech_prob.toFixed(2)}`
    }
    const segWords = (segment.text ?? '').trim().split(/\s+/).filter(Boolean).length
    if (typeof segment.avg_logprob === 'number' && segWords >= 3 && segment.avg_logprob < GARBLE.segmentAvgLogprobBelow) {
      return `segment avg_logprob ${segment.avg_logprob.toFixed(2)}`
    }
  }
  if (NON_LATIN_SCRIPT.test(text)) return 'non-latin script'
  if (REPETITION_LOOP.test(text)) return 'repeated phrase loop'
  if (NON_ENGLISH_WORDS.test(text) || NGUNI_STEMS.test(text)) return 'non-english words detected'
  if (text.length >= 12 && text.endsWith(',')) return 'trailing comma fragment'
  if (WHISPER_BOILERPLATE.test(text)) {
    const lowConf = (meanLogprob !== null && meanLogprob < -0.45) || result.segments.some((s) => typeof s.no_speech_prob === 'number' && s.no_speech_prob > 0.35)
    if (lowConf) return 'whisper hallucination'
  }
  return null
}

/** Common English capitalized words (days, months, brands, platforms) that are NOT mangled contact names. */
const COMMON_PROPER_NOUNS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'google', 'apple', 'microsoft', 'amazon', 'meta', 'openai', 'anthropic', 'claude', 'gemini', 'chatgpt', 'deepseek', 'groq', 'whisper',
  'android', 'iphone', 'ipad', 'macos', 'windows', 'linux', 'ubuntu', 'docker', 'github', 'gitlab', 'vercel', 'cloudflare', 'tailscale',
  'slack', 'whatsapp', 'teams', 'zoom', 'linkedin', 'twitter', 'instagram', 'tiktok', 'youtube', 'reddit', 'facebook', 'gmail', 'outlook', 'sharepoint', 'clickup',
  'english', 'zulu', 'isizulu', 'xhosa', 'afrikaans', 'south', 'africa', 'african', 'durban', 'johannesburg', 'pretoria', 'cape', 'town',
  'okay', 'yes', 'no', 'yeah', 'hey', 'hello', 'thanks', 'thank', 'please', 'sorry', 'sure', 'right', 'well', 'just', 'like', 'also', 'actually', 'basically', 'maybe', 'probably',
])

function sharesSubstring(a: string, b: string, minLen: number): boolean {
  if (a.length < minLen || b.length < minLen) return false
  for (let i = 0; i <= a.length - minLen; i += 1) {
    if (b.includes(a.slice(i, i + minLen))) return true
  }
  return false
}

/** Sound key with aspirated consonant digraphs (th/kh/bh/dh) collapsed so Nguni names match English phonetic spellings. */
function properNounKey(text: string): string {
  return soundKey(text).replace(/([tkbd])h/g, '$1')
}

/**
 * Checks whether Groq Whisper likely mangled a known person, place or company name (from memory/contacts).
 * Returns a short reason string if a likely name came out garbled, or null when names look clean.
 */
export function mangledProperNounReason(result: GroqResult, names: readonly string[]): string | null {
  const cleanNames = [...new Set(names.map((n) => n.trim()).filter((n) => n.length >= 4))]
  if (cleanNames.length === 0 || result.text.trim() === '') return null

  const exactKnown = new Set<string>()
  const knownCandidates: string[] = []
  const seenCand = new Set<string>()
  const addCandidate = (value: string): void => {
    const key = value.toLowerCase()
    if (value.length < 4 || seenCand.has(key)) return
    seenCand.add(key)
    knownCandidates.push(value)
  }

  for (const name of cleanNames) {
    exactKnown.add(name.toLowerCase())
    addCandidate(name)
    for (const part of name.split(/\s+/)) {
      const clean = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
      if (clean.length >= 3) exactKnown.add(clean.toLowerCase())
      if (clean.length >= 5) addCandidate(clean)
    }
  }

  const wordMatches = [...result.text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)]
  const words = wordMatches.map((m) => ({
    word: m[0],
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }))

  // 1. Compare 1-word and 2-word spans against known memory/contact names for phonetic/spelling mangling.
  for (let i = 0; i < words.length; i += 1) {
    for (let size = 2; size >= 1; size -= 1) {
      if (i + size > words.length) continue
      const first = words[i]!
      const last = words[i + size - 1]!
      const span = result.text.slice(first.start, last.end)
      if (!/^[\p{L}\p{N}'’-]+(?:[ \t]+[\p{L}\p{N}'’-]+)*$/u.test(span)) continue
      const lower = span.toLowerCase()
      if (exactKnown.has(lower)) continue
      if (size === 1) {
        if (!/^\p{Lu}/u.test(first.word)) continue
        if (/^[A-Z0-9]{2,6}$/.test(first.word)) continue // acronym (PR, API, AI, PDF)
        if (COMMON_PROPER_NOUNS.has(lower)) continue
      }
      const plainHeard = lower.replace(/[^\p{L}\p{N}]/gu, '')
      const heardKey = properNounKey(span)
      if (heardKey.length < 4) continue

      for (const name of knownCandidates) {
        const nameWords = name.split(/\s+/).length
        if (nameWords > size) continue
        const plainName = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
        if (plainHeard === plainName || plainHeard.startsWith(plainName) || plainName.startsWith(plainHeard)) continue
        if (soundsLike(span, name)) {
          return `mangled name "${span}" (near ${name})`
        }
        if (size === 1 && nameWords === 1 && name.length >= 6 && plainHeard.length >= 5 && Math.abs(plainHeard.length - plainName.length) <= 3) {
          const nameKey = properNounKey(name)
          const maxDist = nameKey.length >= 8 ? 3 : 2
          if (nameKey.length >= 6 && editDistance(heardKey, nameKey, maxDist) <= maxDist) {
            if (maxDist <= 2 || editDistance(heardKey, nameKey, 2) <= 2 || sharesSubstring(heardKey, nameKey, 3)) {
              return `mangled name "${span}" (near ${name})`
            }
          }
          // Shared >= 5-char phonetic core catches mangled multi-syllable names (e.g. "Natasha" vs "Mthashana" sharing "tasha").
          if (nameKey.length >= 7 && heardKey.length >= 6 && sharesSubstring(heardKey, nameKey, 5)) {
            return `mangled name "${span}" (near ${name})`
          }
        }
      }
    }
  }

  // 2. Flag unknown mid-sentence capitalized proper nouns in lower-confidence Whisper segments.
  for (const seg of result.segments) {
    if (typeof seg.avg_logprob !== 'number' || seg.avg_logprob >= -0.45) continue
    const segText = (seg.text ?? '').trim()
    if (segText === '') continue
    const midCaps = segText.matchAll(/(?:[a-z][,;]?\s+)([A-Z][a-z]{3,})\b/g)
    for (const m of midCaps) {
      const candidate = m[1] ?? ''
      const lower = candidate.toLowerCase()
      if (candidate === '' || exactKnown.has(lower) || COMMON_PROPER_NOUNS.has(lower)) continue
      return `uncertain proper noun "${candidate}" (avg_logprob ${seg.avg_logprob.toFixed(2)})`
    }
  }

  return null
}

/** Transcribes a raw encoded audio buffer (wav, mp3, m4a, ogg, etc.) via Groq Whisper. Throws a GroqError. */
export async function transcribeAudioBufferWithGroq(
  deps: GroqDeps,
  audio: Buffer,
  filename: string,
  mimeType: string,
  options: { model?: string; names?: string[]; signal?: AbortSignal } = {},
): Promise<GroqResult> {
  const key = deps.key()
  if (key === null || key.trim() === '') throw new GroqError(401, 'No Groq key')
  if (audio.length > GROQ_MAX_WAV_BYTES) throw new GroqError(413, 'Too long for one Groq request')
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), filename)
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

/** One recording (16 kHz mono PCM16) through Groq: whole audio, verbose_json, no language given so Whisper detects it. */
export async function transcribeWithGroq(
  deps: GroqDeps,
  pcm: Buffer,
  options: { model?: string; names?: string[]; signal?: AbortSignal } = {},
): Promise<GroqResult> {
  const wav = wavFromPcm(pcm, INPUT_RATE)
  return transcribeAudioBufferWithGroq(deps, wav, 'audio.wav', 'audio/wav', options)
}

export interface AntigravityRouteDep {
  available: () => boolean
  transcribe: () => Promise<string>
}

export interface RouterDeps extends GroqDeps {
  /** 'groq' = smart routing (default), 'antigravity' = Gemini AI Pro directly, 'gemini' = Gemini API only. */
  provider: 'groq' | 'antigravity' | 'gemini'
  /** Full phone takes always try the fast provider first. */
  phoneTake?: boolean
  model?: string
  names?: string[]
  /** The caller's own cancel or deadline: when it fires, nothing more is tried. */
  signal?: AbortSignal
  /** Gemini AI Pro via Antigravity CLI (`agy`), when installed, signed in and not rate-limited. */
  antigravity?: AntigravityRouteDep
  /** Whether a Gemini API key is configured for fallback. Defaults to true when omitted. */
  hasGeminiKey?: () => boolean
  /** The Gemini dictation model over the whole audio, as before. */
  gemini: () => Promise<string>
  /** One log line: which path was used. Never audio, never a key. */
  log?: (message: string, fields: Record<string, unknown>) => void
}

/**
 * The router every transcription goes through. Returns the text and the path it came from.
 */
export async function routeTranscription(deps: RouterDeps, pcm: Buffer): Promise<{ text: string; path: TranscriptionPath }> {
  const log = (path: TranscriptionPath, fields: Record<string, unknown> = {}): void => deps.log?.('Transcription path', { path, bytes: pcm.length, ...fields })
  const hasGemini = (): boolean => deps.hasGeminiKey?.() ?? true
  const hasGroqKey = (): boolean => {
    const key = deps.key()
    return key !== null && key.trim() !== ''
  }

  const callGroq = async (): Promise<GroqResult> => {
    const timeout = AbortSignal.timeout(GROQ_TIMEOUT_MS)
    const signal = deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout])
    return transcribeWithGroq(deps, pcm, {
      ...(deps.model === undefined ? {} : { model: deps.model }),
      ...(deps.names === undefined ? {} : { names: deps.names }),
      signal,
    })
  }

  const tryAntigravity = async (
    path: 'antigravity-chosen' | 'antigravity-garbled' | 'antigravity-long' | 'antigravity-groq-failed' | 'antigravity-no-groq-key',
    fields: Record<string, unknown> = {},
  ): Promise<{ ok: true; text: string; path: TranscriptionPath } | { ok: false; rateLimited: boolean; error: unknown }> => {
    if (deps.antigravity === undefined || !deps.antigravity.available()) {
      return { ok: false, rateLimited: false, error: new AntigravityError('Antigravity unavailable') }
    }
    const started = Date.now()
    try {
      const text = await deps.antigravity.transcribe()
      if (unusableTranscript(text)) throw new AntigravityError('No usable transcript returned')
      log(path, { ms: Date.now() - started, ...fields })
      return { ok: true, text, path }
    } catch (error) {
      if (deps.signal?.aborted === true) throw error
      const rateLimited = error instanceof AntigravityError && error.rateLimited
      deps.log?.('Antigravity transcription fallback', {
        path,
        ms: Date.now() - started,
        rateLimited,
        ...(!deps.phoneTake ? { reason: error instanceof Error ? error.message.slice(0, 160) : String(error) } : {}),
      })
      return { ok: false, rateLimited, error }
    }
  }

  // Explicit Gemini choices still get an independent fallback when the selected service fails.
  if (deps.provider !== 'groq') {
    const attempt = deps.provider === 'antigravity' ? await tryAntigravity('antigravity-chosen') : undefined
    if (attempt?.ok) return { text: attempt.text, path: attempt.path }
    let failure = attempt?.error
    if (deps.provider === 'gemini' || hasGemini()) {
      const path = deps.provider === 'gemini' ? 'gemini-chosen' : 'gemini-antigravity-fallback'
      try {
        const text = await deps.gemini()
        log(path)
        return { text, path }
      } catch (error) {
        if (deps.signal?.aborted === true) throw error
        failure = error
      }
    }
    if (!hasGroqKey()) throw failure
    const groq = await callGroq()
    const path = deps.provider === 'gemini' ? 'groq-gemini-fallback' : 'groq-antigravity-fallback'
    log(path)
    return { text: groq.text, path }
  }

  // ---- Mode 3 (DEFAULT): Smart routing (Groq fast first, Antigravity on garbled/non-English/>60s, Gemini API fallback) ----
  const seconds = pcm.length / (INPUT_RATE * 2)

  // Long audio (> 60 s): route to Antigravity when available; fall through to Groq / Gemini API if it fails or is rate-limited.
  if (!deps.phoneTake && seconds > LONG_AUDIO_SECONDS && deps.antigravity?.available() === true) {
    const attempt = await tryAntigravity('antigravity-long', { seconds: Math.round(seconds) })
    if (attempt.ok) return { text: attempt.text, path: attempt.path }
  }

  if (!hasGroqKey()) {
    const attempt = await tryAntigravity('antigravity-no-groq-key')
    if (attempt.ok) return { text: attempt.text, path: attempt.path }
    log('gemini-no-groq-key')
    return { text: await deps.gemini(), path: 'gemini-no-groq-key' }
  }

  const started = Date.now()
  let result: GroqResult | null = null
  try {
    result = await callGroq()
    if (deps.phoneTake && unusableTranscript(result.text)) throw new Error('No usable transcript returned')
  } catch (error) {
    // The caller gave up: no fallback call on top of it.
    if (deps.signal?.aborted === true) throw error
    const groqStatus = error instanceof GroqError ? error.status : 'error'
    const attempt = await tryAntigravity('antigravity-groq-failed', { groqMs: Date.now() - started, status: groqStatus })
    if (attempt.ok) return { text: attempt.text, path: attempt.path }
    log('gemini-groq-failed', { ms: Date.now() - started, status: groqStatus })
    return { text: await deps.gemini(), path: 'gemini-groq-failed' }
  }

  const wordCount = result.text.trim() === '' ? 0 : result.text.trim().split(/\s+/).length
  const reason =
    garbledReason(result) ??
    mangledProperNounReason(result, deps.names ?? []) ??
    (seconds >= 20 && wordCount < seconds / 6 ? 'unexpectedly short for audio duration' : null)

  if (reason === null) {
    log('groq', { ms: Date.now() - started })
    return { text: result.text, path: 'groq' }
  }

  // A fallback that comes back far too short for the audio (a 43 s note that became one word, 15 Dec 2026) must not
  // replace the first pass. The best of what we have wins, and when nothing is long enough the whole audio is written
  // down again in pieces, so no part of it is dropped.
  const words = (text: string): number => (text.trim() === '' ? 0 : text.trim().split(/\s+/).length)
  const tooShort = (text: string): boolean => seconds >= 20 && words(text) < seconds / 6
  const settle = async (text: string, path: TranscriptionPath): Promise<{ text: string; path: TranscriptionPath }> => {
    if (deps.phoneTake && unusableTranscript(text)) return { text: result.text, path: 'groq' }
    if (!tooShort(text)) return { text, path }
    let best = words(result.text) > words(text) ? result.text : text
    if (tooShort(best)) {
      const pieces = await transcribeInPieces(deps, pcm).catch(() => '')
      if (words(pieces) > words(best)) best = pieces
    }
    deps.log?.('Transcription fallback was too short for the audio', { path, bytes: pcm.length, words: words(text), kept: words(best) })
    return { text: best, path }
  }

  const agy = await tryAntigravity('antigravity-garbled', { groqMs: Date.now() - started, reason })
  if (agy.ok) return settle(agy.text, agy.path)

  if (hasGemini()) {
    log('gemini-garbled', { ms: Date.now() - started, reason })
    try {
      return await settle(await deps.gemini(), 'gemini-garbled')
    } catch (error) {
      if (deps.signal?.aborted === true) throw error
      deps.log?.('Gemini transcription fallback failed', { reason })
    }
  }

  const recovered = await settle(result.text, 'groq-garbled-fallback')
  deps.signal?.throwIfAborted()
  if (recovered.text.trim() !== '') {
    log(recovered.path, { ms: Date.now() - started, reason })
    return recovered
  }
  throw agy.error
}

/** The whole audio written down by Groq in 30 s pieces, joined in order. */
export async function transcribeInPieces(deps: RouterDeps, pcm: Buffer): Promise<string> {
  const piece = INPUT_RATE * 2 * 30
  const parts: string[] = []
  for (let at = 0; at < pcm.length; at += piece) {
    const timeout = AbortSignal.timeout(GROQ_TIMEOUT_MS)
    const signal = deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout])
    const out = await transcribeWithGroq(deps, pcm.subarray(at, Math.min(pcm.length, at + piece)), {
      ...(deps.model === undefined ? {} : { model: deps.model }),
      ...(deps.names === undefined ? {} : { names: deps.names }),
      signal,
    })
    if (out.text.trim() !== '') parts.push(out.text.trim())
  }
  return parts.join(' ')
}
