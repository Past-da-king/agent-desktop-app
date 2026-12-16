/**
 * Gemini AI Pro via the Antigravity CLI (`agy`) for audio transcription and video/audio understanding.
 *
 * Runs `agy` headless in an isolated temp folder holding ONLY the target media file, using
 * `--output-format json` and `gemini-4-hydrogen-medium`. Parses the JSON envelope and structured
 * inner JSON robustly, logs token usage (never audio or credentials), enforces timeouts and temp-dir
 * cleanup, and tracks rate-limit cooldowns so callers fall back cleanly to Gemini API / Groq.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { extname, join } from 'node:path'

import { antigravityIdentity, engineHomeEnv, type HomeEntry } from '../runtime/account-home'
import { findAgy } from '../runtime/cli-agent'
import { INPUT_RATE, wavFromPcm } from './gemini'

export const ANTIGRAVITY_MEDIA_MODEL = 'gemini-4-hydrogen-medium'
export const ANTIGRAVITY_AUDIO_TIMEOUT_MS = 90_000
export const ANTIGRAVITY_VIDEO_TIMEOUT_MS = 180_000
/** How long to rest after a rate-limit / quota failure before trying `agy` again. */
export const ANTIGRAVITY_QUOTA_COOLDOWN_MS = 10 * 60_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024

export interface AntigravityUsage {
  inputTokens?: number
  outputTokens?: number
  thinkingTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
  durationSeconds?: number
  conversationId?: string
}

export interface AntigravityTranscriptionResult {
  text: string
  gloss: string
  model: string
  ms: number
  usage?: AntigravityUsage
}

export interface AntigravityDescribeResult {
  transcript: string
  gloss: string
  visualSummary: string
  summary: string
  model: string
  ms: number
  usage?: AntigravityUsage
}

export class AntigravityError extends Error {
  readonly rateLimited: boolean
  readonly code: number | null
  constructor(message: string, options: { rateLimited?: boolean; code?: number | null } = {}) {
    super(message)
    this.name = 'AntigravityError'
    this.rateLimited = options.rateLimited === true
    this.code = options.code ?? null
  }
}

export interface AgyRunInput {
  program: string
  args: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
}

export interface AgyRunOutput {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type AgyRunner = (input: AgyRunInput) => Promise<AgyRunOutput>

export interface AntigravityAccess {
  program: string
  env: Record<string, string>
  email: string
  plan: string
}

/** True when `agy` output or stderr indicates quota exhaustion / rate limiting. */
export function isAntigravityRateLimit(text: string): boolean {
  return /rate.?limit|quota|429|resource.?exhausted|too many requests|usage limit|limit reached|capacity|overloaded|try again later/i.test(text)
}

/** Tracks temporary cooldown after an AI Pro quota / rate-limit error so fallback happens immediately. */
export class AntigravityQuota {
  private until = 0
  private lastReason = ''

  constructor(private readonly now: () => number = Date.now) {}

  isRateLimited(at: number = this.now()): boolean {
    return at < this.until
  }

  remainingMs(at: number = this.now()): number {
    return Math.max(0, this.until - at)
  }

  reason(): string {
    return this.lastReason
  }

  markRateLimited(reason: string, at: number = this.now(), cooldownMs: number = ANTIGRAVITY_QUOTA_COOLDOWN_MS): void {
    this.lastReason = reason
    this.until = Math.max(this.until, at + Math.max(1_000, cooldownMs))
  }

  reset(): void {
    this.until = 0
    this.lastReason = ''
  }
}

/**
 * Finds an installed and signed-in `agy` binary + login environment, with no hardcoded paths.
 * Checks configured `antigravity` account homes first, then the computer's shared HOME login.
 */
export function resolveAntigravityAccess(options: {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  homes?: () => HomeEntry[]
} = {}): AntigravityAccess | null {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const override = env['AGENT_ANTIGRAVITY_PATH']?.trim() ?? ''
  const program = findAgy(override, env, home, platform)
  if (program === null) return null

  const entries: HomeEntry[] = []
  if (options.homes !== undefined) {
    for (const entry of options.homes()) {
      if (entry.cli === 'antigravity') entries.push(entry)
    }
  }
  if (!entries.some((entry) => entry.shared)) {
    entries.push({ cli: 'antigravity', dir: home, shared: true })
  }

  for (const entry of entries) {
    const id = antigravityIdentity(entry.dir)
    if (id.signedIn) {
      return { program, env: engineHomeEnv(entry, env), email: id.email, plan: id.plan }
    }
  }
  return null
}

/** Runs `agy` headless with bounded stdout/stderr, AbortSignal propagation and a hard timeout. */
export async function runAgyProcess(input: AgyRunInput): Promise<AgyRunOutput> {
  if (input.signal?.aborted === true) throw new AntigravityError('cancelled', { code: -1 })
  return new Promise<AgyRunOutput>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const child = spawn(input.program, input.args, {
      cwd: input.cwd,
      env: input.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stopChild = (): void => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already exited
        }
      }, 2_000)
      killTimer.unref?.()
    }

    const hardTimer = setTimeout(() => {
      timedOut = true
      stopChild()
    }, input.timeoutMs + 5_000)
    hardTimer.unref?.()

    const onAbort = (): void => {
      stopChild()
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(hardTimer)
      if (killTimer !== null) clearTimeout(killTimer)
      input.signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8')
    })

    child.once('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new AntigravityError(error.message))
    })

    child.once('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

export interface ParsedAgyEnvelope {
  status: string
  response: string
  error: string
  usage?: AntigravityUsage
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function extractUsage(raw: Record<string, unknown>): AntigravityUsage | undefined {
  const u = typeof raw['usage'] === 'object' && raw['usage'] !== null ? (raw['usage'] as Record<string, unknown>) : null
  const durationSeconds = asNumber(raw['duration_seconds'])
  const conversationId = typeof raw['conversation_id'] === 'string' && raw['conversation_id'].trim() !== '' ? raw['conversation_id'].trim() : undefined
  if (u === null && durationSeconds === undefined && conversationId === undefined) return undefined
  const out: AntigravityUsage = {}
  const inputTokens = u === null ? undefined : asNumber(u['input_tokens'])
  const outputTokens = u === null ? undefined : asNumber(u['output_tokens'])
  const thinkingTokens = u === null ? undefined : asNumber(u['thinking_tokens'])
  const cacheReadTokens = u === null ? undefined : asNumber(u['cache_read_tokens'])
  const totalTokens = u === null ? undefined : asNumber(u['total_tokens'])
  if (inputTokens !== undefined) out.inputTokens = inputTokens
  if (outputTokens !== undefined) out.outputTokens = outputTokens
  if (thinkingTokens !== undefined) out.thinkingTokens = thinkingTokens
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens
  if (totalTokens !== undefined) out.totalTokens = totalTokens
  if (durationSeconds !== undefined) out.durationSeconds = durationSeconds
  if (conversationId !== undefined) out.conversationId = conversationId
  return out
}

/**
 * Parses `agy --output-format json` (or `stream-json` NDJSON / plain text fallback) robustly,
 * ignoring any leading spinner or status lines before the JSON object.
 */
export function parseAgyEnvelope(stdout: string): ParsedAgyEnvelope {
  const trimmed = stdout.trim()
  if (trimmed === '') return { status: '', response: '', error: '' }

  // 1. Direct JSON object (`--output-format json`)
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      if ('response' in obj || 'status' in obj || 'error' in obj) {
        const usage = extractUsage(obj)
        return {
          status: typeof obj['status'] === 'string' ? obj['status'] : '',
          response: typeof obj['response'] === 'string' ? obj['response'] : '',
          error: typeof obj['error'] === 'string' ? obj['error'] : typeof obj['message'] === 'string' ? obj['message'] : '',
          ...(usage === undefined ? {} : { usage }),
        }
      }
    }
  } catch {
    // Fall through to line-by-line parsing (stream-json or noisy stdout).
  }

  // 2. Scan lines from last to first for a JSON envelope or stream-json result/agent_response events.
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  let streamed = ''
  let lastUsage: AntigravityUsage | undefined
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const obj = JSON.parse(line) as Record<string, unknown>
      const usage = extractUsage(obj)
      if (usage !== undefined) lastUsage = usage
      if (obj['event'] === 'result') {
        const response = typeof obj['response'] === 'string' ? obj['response'] : streamed
        return {
          status: typeof obj['status'] === 'string' ? obj['status'] : 'SUCCESS',
          response,
          error: typeof obj['error'] === 'string' ? obj['error'] : '',
          ...(lastUsage === undefined ? {} : { usage: lastUsage }),
        }
      }
      if (obj['event'] === 'step_update' && typeof obj['step_update'] === 'object' && obj['step_update'] !== null) {
        const s = obj['step_update'] as Record<string, unknown>
        if (s['step_type'] === 'agent_response' && typeof s['text_delta'] === 'string') {
          streamed += s['text_delta']
        }
      }
      if (obj['event'] === 'error' && typeof obj['message'] === 'string') {
        return { status: 'ERROR', response: '', error: obj['message'], ...(lastUsage === undefined ? {} : { usage: lastUsage }) }
      }
      if ('response' in obj && typeof obj['response'] === 'string') {
        return {
          status: typeof obj['status'] === 'string' ? obj['status'] : 'SUCCESS',
          response: obj['response'],
          error: typeof obj['error'] === 'string' ? obj['error'] : '',
          ...(lastUsage === undefined ? {} : { usage: lastUsage }),
        }
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  if (streamed.trim() !== '') {
    return { status: 'SUCCESS', response: streamed.trim(), error: '', ...(lastUsage === undefined ? {} : { usage: lastUsage }) }
  }

  // 3. Fallback: try slicing the last top-level JSON object from stdout.
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>
      if ('response' in obj || 'status' in obj) {
        const usage = extractUsage(obj)
        return {
          status: typeof obj['status'] === 'string' ? obj['status'] : '',
          response: typeof obj['response'] === 'string' ? obj['response'] : '',
          error: typeof obj['error'] === 'string' ? obj['error'] : '',
          ...(usage === undefined ? {} : { usage }),
        }
      }
    } catch {
      // Fall through to raw text.
    }
  }

  return { status: '', response: trimmed, error: '' }
}

/** Strips optional markdown code fences and extracts the inner JSON object if present. */
function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  if (cleaned === '') return null
  try {
    const parsed = JSON.parse(cleaned) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Try substring between outermost braces.
  }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  return null
}

/** Parses the structured transcription answer (`{ transcript, gloss }`), with plain-text fallback. */
export function parseTranscriptionJson(raw: string): { text: string; gloss: string } {
  const obj = extractJsonObject(raw)
  if (obj !== null) {
    const transcript = typeof obj['transcript'] === 'string' ? obj['transcript'].trim() : typeof obj['text'] === 'string' ? obj['text'].trim() : ''
    const gloss = typeof obj['gloss'] === 'string' ? obj['gloss'].trim() : ''
    return { text: transcript, gloss }
  }
  const plain = raw.trim().replace(/^["'`]+|["'`]+$/g, '').trim()
  return { text: plain, gloss: '' }
}

/** Parses the structured media description answer (`{ transcript, gloss, visualSummary, summary }`). */
export function parseMediaDescribeJson(raw: string): { transcript: string; gloss: string; visualSummary: string; summary: string } {
  const obj = extractJsonObject(raw)
  if (obj !== null) {
    return {
      transcript: typeof obj['transcript'] === 'string' ? obj['transcript'].trim() : '',
      gloss: typeof obj['gloss'] === 'string' ? obj['gloss'].trim() : '',
      visualSummary: typeof obj['visualSummary'] === 'string' ? obj['visualSummary'].trim() : typeof obj['visual_summary'] === 'string' ? obj['visual_summary'].trim() : '',
      summary: typeof obj['summary'] === 'string' ? obj['summary'].trim() : '',
    }
  }
  const plain = raw.trim()
  return { transcript: '', gloss: '', visualSummary: '', summary: plain }
}

export function buildTranscriptionPrompt(names: string[] = []): string {
  const vocab = names.map((name) => name.trim()).filter((name) => name !== '').slice(0, 80)
  const vocabLine = vocab.length === 0 ? '' : `\nKnown names and terms (prefer these spellings if spoken): ${vocab.join(', ')}.`
  return [
    'Listen to audio.wav in this directory and transcribe every spoken word verbatim.',
    'Keep isiZulu, English, and any other languages or code-switching exactly as spoken. Do not translate or paraphrase the transcript.',
    'If nobody speaks or the audio is silence or noise only, return an empty string for transcript.',
    vocabLine,
    'Reply ONLY with a single JSON object and nothing else (no markdown fences, no commentary):',
    '{"transcript": "<verbatim transcript as spoken>", "gloss": "<brief English translation only if non-English words were spoken, else empty string>"}',
  ].filter((line) => line !== '').join('\n')
}

export function buildMediaDescribePrompt(filename: string, kind: 'video' | 'audio', focus?: string): string {
  const ask = (focus ?? '').trim()
  const focusLine = ask === '' ? '' : `\nFocus especially on answering this question: ${ask}`
  return [
    kind === 'video'
      ? `Watch and listen to ${filename} in this directory (inspect both the video frames and the full audio track).`
      : `Listen to ${filename} in this directory.`,
    'Transcribe all spoken audio verbatim, keeping isiZulu, English, and any other languages exactly as spoken.',
    focusLine,
    'Reply ONLY with a single JSON object and nothing else (no markdown fences, no commentary):',
    '{"transcript": "<verbatim spoken audio transcript, or empty string if no speech>", "gloss": "<brief English translation only if non-English speech is present, else empty string>", "visualSummary": "<concise description of visuals, scenes, actions, and on-screen text, or empty string for audio-only>", "summary": "<1-3 sentence overall summary combining visuals and audio>"}',
  ].filter((line) => line !== '').join('\n')
}

function stageFileIntoTempDir(sourcePath: string, tempDir: string, targetName: string): string {
  const dest = join(tempDir, targetName)
  try {
    linkSync(sourcePath, dest)
  } catch {
    copyFileSync(sourcePath, dest)
  }
  return dest
}

function usageLogFields(kind: 'audio' | 'video', model: string, bytes: number, ms: number, status: string, usage?: AntigravityUsage): Record<string, unknown> {
  return {
    kind,
    model,
    bytes,
    ms,
    status,
    ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage?.thinkingTokens === undefined ? {} : { thinkingTokens: usage.thinkingTokens }),
    ...(usage?.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  }
}

export interface AntigravityCallDeps {
  access: () => AntigravityAccess | null
  quota: AntigravityQuota
  runner?: AgyRunner
  log?: (message: string, fields: Record<string, unknown>) => void
  model?: string
}

async function runIsolatedAgy(
  deps: AntigravityCallDeps,
  options: {
    kind: 'audio' | 'video'
    bytes: number
    timeoutMs: number
    prompt: string
    stage: (tempDir: string) => void
    signal?: AbortSignal
  },
): Promise<{ response: string; model: string; ms: number; usage?: AntigravityUsage }> {
  if (deps.quota.isRateLimited()) {
    throw new AntigravityError('Gemini AI Pro (Antigravity) is resting after a quota limit.', { rateLimited: true })
  }
  const access = deps.access()
  if (access === null) {
    throw new AntigravityError('Gemini AI Pro (Antigravity) is not installed or signed in on this computer.')
  }
  const model = (deps.model ?? '').trim() || ANTIGRAVITY_MEDIA_MODEL
  const run = deps.runner ?? runAgyProcess
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-agy-media-'))
  const started = Date.now()
  try {
    options.stage(tempDir)
    const timeoutSec = Math.max(15, Math.ceil(options.timeoutMs / 1000))
    const args = [
      '-p', options.prompt,
      '--model', model,
      '--output-format', 'json',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
      '--print-timeout', `${timeoutSec}s`,
    ]
    const output = await run({
      program: access.program,
      args,
      cwd: tempDir,
      env: access.env,
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const ms = Date.now() - started
    if (options.signal?.aborted === true) {
      throw new AntigravityError('cancelled', { code: -1 })
    }
    if (output.timedOut) {
      deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, 'timeout'))
      throw new AntigravityError(`Gemini AI Pro (Antigravity) timed out after ${timeoutSec}s.`, { code: output.code })
    }
    const envelope = parseAgyEnvelope(output.stdout)
    const combinedErr = [envelope.error, output.stderr, envelope.status !== 'SUCCESS' ? envelope.response : ''].filter((s) => s.trim() !== '').join(' | ')
    if (output.code !== 0 || (envelope.status !== '' && envelope.status !== 'SUCCESS')) {
      const rateLimited = isAntigravityRateLimit(combinedErr)
      if (rateLimited) deps.quota.markRateLimited(combinedErr.slice(0, 200))
      deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, rateLimited ? 'rate_limited' : 'error', envelope.usage))
      throw new AntigravityError(
        rateLimited ? 'Gemini AI Pro (Antigravity) reached its usage limit.' : (envelope.error || output.stderr.trim() || `agy exited with code ${output.code}`),
        { rateLimited, code: output.code },
      )
    }
    deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, 'ok', envelope.usage))
    return { response: envelope.response, model, ms, ...(envelope.usage === undefined ? {} : { usage: envelope.usage }) }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/** Transcribes 16 kHz mono PCM16 audio via `agy` in an isolated temp folder holding only `audio.wav`. */
export async function transcribeWithAntigravity(
  deps: AntigravityCallDeps,
  pcm: Buffer,
  options: { names?: string[]; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AntigravityTranscriptionResult> {
  const wav = wavFromPcm(pcm, INPUT_RATE)
  const timeoutMs = options.timeoutMs ?? Math.max(ANTIGRAVITY_AUDIO_TIMEOUT_MS, Math.round(30_000 + (pcm.length / (INPUT_RATE * 2)) * 750))
  const result = await runIsolatedAgy(deps, {
    kind: 'audio',
    bytes: wav.length,
    timeoutMs,
    prompt: buildTranscriptionPrompt(options.names),
    stage: (tempDir) => writeFileSync(join(tempDir, 'audio.wav'), wav, { mode: 0o600 }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const parsed = parseTranscriptionJson(result.response)
  return {
    text: parsed.text,
    gloss: parsed.gloss,
    model: result.model,
    ms: result.ms,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  }
}

/** Describes and transcribes a local video or audio file via `agy` in an isolated temp folder holding only that file. */
export async function describeMediaWithAntigravity(
  deps: AntigravityCallDeps,
  filePath: string,
  kind: 'video' | 'audio',
  options: { prompt?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AntigravityDescribeResult> {
  const info = statSync(filePath)
  const ext = extname(filePath).toLowerCase() || (kind === 'video' ? '.mp4' : '.wav')
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : kind === 'video' ? '.mp4' : '.wav'
  const filename = `media${safeExt}`
  const timeoutMs = options.timeoutMs ?? (kind === 'video' ? ANTIGRAVITY_VIDEO_TIMEOUT_MS : ANTIGRAVITY_AUDIO_TIMEOUT_MS)
  const result = await runIsolatedAgy(deps, {
    kind,
    bytes: info.size,
    timeoutMs,
    prompt: buildMediaDescribePrompt(filename, kind, options.prompt),
    stage: (tempDir) => { stageFileIntoTempDir(filePath, tempDir, filename) },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const parsed = parseMediaDescribeJson(result.response)
  return {
    transcript: parsed.transcript,
    gloss: parsed.gloss,
    visualSummary: parsed.visualSummary,
    summary: parsed.summary,
    model: result.model,
    ms: result.ms,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  }
}

export interface AntigravityMediaClient {
  /** True when `agy` is installed and signed in (even if temporarily in quota cooldown). */
  signedIn(): boolean
  /** True when `agy` is installed, signed in, and not currently in a rate-limit cooldown. */
  available(): boolean
  quota: AntigravityQuota
  transcribe(pcm: Buffer, options?: { names?: string[]; signal?: AbortSignal; timeoutMs?: number }): Promise<AntigravityTranscriptionResult>
  describeFile(filePath: string, kind: 'video' | 'audio', options?: { prompt?: string; signal?: AbortSignal; timeoutMs?: number }): Promise<AntigravityDescribeResult>
}

export function createAntigravityMedia(options: {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  homes?: () => HomeEntry[]
  runner?: AgyRunner
  log?: (message: string, fields: Record<string, unknown>) => void
  model?: string
  quota?: AntigravityQuota
} = {}): AntigravityMediaClient {
  const quota = options.quota ?? new AntigravityQuota()
  const access = (): AntigravityAccess | null =>
    resolveAntigravityAccess({
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.homes === undefined ? {} : { homes: options.homes }),
    })
  const deps: AntigravityCallDeps = {
    access,
    quota,
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.model === undefined ? {} : { model: options.model }),
  }
  return {
    quota,
    signedIn: () => access() !== null,
    available: () => !quota.isRateLimited() && access() !== null,
    transcribe: (pcm, callOptions) => transcribeWithAntigravity(deps, pcm, callOptions),
    describeFile: (filePath, kind, callOptions) => describeMediaWithAntigravity(deps, filePath, kind, callOptions),
  }
}
