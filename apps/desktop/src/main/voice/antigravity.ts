/**
 * Gemini AI Pro via the Antigravity CLI (`agy`) for audio transcription and video/audio understanding.
 *
 * Audio transcription defaults to `gemini-4-hydrogen-low` over a persistent `agy acp` (Agent Client Protocol)
 * stdio session with inline audio blocks (`type: "audio"`): zero tool round-trips, ~9.4k cached prompt tokens,
 * ~2.3-4.1 s warm latency (vs ~7.3-7.7 s spawning `agy -p` per call). Automatically rotates sessions after
 * 8 turns, shuts down after 15 min idle, falls back to one-shot `agy -p` if ACP fails or audio exceeds the
 * inline size limit, logs token usage (never audio or credentials), and tracks rate-limit cooldowns so callers
 * fall back cleanly to Gemini API / Groq.
 *
 * Video understanding (`media_describe`) uses `gemini-4-hydrogen-medium` in an isolated temp folder holding
 * ONLY the target media file via `--output-format json`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { extname, join } from 'node:path'

import { antigravityIdentity, engineHomeEnv, type HomeEntry } from '../runtime/account-home'
import { findAgy } from '../runtime/cli-agent'
import { INPUT_RATE, wavFromPcm } from './gemini'

/** Default model for voice-note transcription (fastest and most accurate on isiZulu + English). */
export const ANTIGRAVITY_AUDIO_MODEL = 'gemini-4-hydrogen-low'
/** Default model for video understanding (`media_describe`). */
export const ANTIGRAVITY_VIDEO_MODEL = 'gemini-4-hydrogen-medium'
/** Kept as an alias for callers referencing the default transcription model. */
export const ANTIGRAVITY_MEDIA_MODEL = ANTIGRAVITY_AUDIO_MODEL

export const ANTIGRAVITY_AUDIO_TIMEOUT_MS = 90_000
export const ANTIGRAVITY_VIDEO_TIMEOUT_MS = 180_000
/** How long to rest after a rate-limit / quota failure before trying `agy` again. */
export const ANTIGRAVITY_QUOTA_COOLDOWN_MS = 10 * 60_000
/** Max WAV size sent inline over ACP (~6.5 min of 16 kHz mono PCM16); larger audio falls back to CLI temp file. */
export const ACP_INLINE_MAX_BYTES = 12 * 1024 * 1024
/** Rotate the warm ACP session after this many clips to prevent context growth or bleed. */
export const ACP_MAX_TURNS_PER_SESSION = 8
/** Shut down an idle persistent ACP process after 15 minutes to avoid holding RAM when unused. */
export const ACP_IDLE_MS = 15 * 60_000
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
  transport?: 'acp' | 'cli'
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
  const inputTokens = u === null ? undefined : (asNumber(u['input_tokens']) ?? asNumber(u['inputTokens']))
  const outputTokens = u === null ? undefined : (asNumber(u['output_tokens']) ?? asNumber(u['outputTokens']))
  const thinkingTokens = u === null ? undefined : (asNumber(u['thinking_tokens']) ?? asNumber(u['thoughtTokens']))
  const cacheReadTokens = u === null ? undefined : (asNumber(u['cache_read_tokens']) ?? asNumber(u['cachedReadTokens']))
  const totalTokens = u === null ? undefined : (asNumber(u['total_tokens']) ?? asNumber(u['totalTokens']))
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

  // 2. Scan lines for a JSON envelope or stream-json result/agent_response events.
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

export function buildTranscriptionPrompt(names: string[] = [], inline = false): string {
  const vocab = names.map((name) => name.trim()).filter((name) => name !== '').slice(0, 80)
  const vocabLine = vocab.length === 0 ? '' : `\nKnown names and terms (prefer these spellings if spoken): ${vocab.join(', ')}.`
  return [
    inline
      ? 'Transcribe ONLY this new audio clip verbatim (ignore any earlier clips in this conversation).'
      : 'Listen to audio.wav in this directory and transcribe every spoken word verbatim.',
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

function usageLogFields(
  kind: 'audio' | 'video',
  model: string,
  bytes: number,
  ms: number,
  status: string,
  usage?: AntigravityUsage,
  transport?: 'acp' | 'cli',
): Record<string, unknown> {
  return {
    kind,
    model,
    ...(transport === undefined ? {} : { transport }),
    bytes,
    ms,
    status,
    ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage?.thinkingTokens === undefined ? {} : { thinkingTokens: usage.thinkingTokens }),
    ...(usage?.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage?.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  }
}

export interface AcpAudioTransport {
  transcribeInline(input: {
    access: AntigravityAccess
    model: string
    wav: Buffer
    prompt: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<{ response: string; usage?: AntigravityUsage }>
  dispose(): void
}

/**
 * Persistent warm `agy acp --stdio` session for inline-audio transcription.
 * Eliminates per-call CLI startup + tool-calling round trips (~2.3-4.1 s warm vs ~7.3-7.7 s CLI).
 * Serializes turns, rotates the ACP session every `ACP_MAX_TURNS_PER_SESSION` clips, and tears
 * down automatically after `ACP_IDLE_MS` of inactivity or on `dispose()`.
 */
export class AgyAcpAudioSession implements AcpAudioTransport {
  private proc: ChildProcess | null = null
  private workDir: string | null = null
  private sessionId: string | null = null
  private sessionModel = ''
  private sessionProgram = ''
  private sessionHome = ''
  private turnsInSession = 0
  private nextId = 1
  private buf = ''
  private stderr = ''
  private collected = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly options: { maxTurns?: number; idleMs?: number } = {}) {}

  private resetIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
    const idleMs = this.options.idleMs ?? ACP_IDLE_MS
    if (idleMs <= 0) return
    this.idleTimer = setTimeout(() => this.dispose(), idleMs)
    this.idleTimer.unref?.()
  }

  dispose(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const err = new AntigravityError('ACP session closed')
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    const proc = this.proc
    this.proc = null
    this.sessionId = null
    this.turnsInSession = 0
    this.buf = ''
    this.stderr = ''
    this.collected = ''
    if (proc !== null) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // already dead
      }
    }
    if (this.workDir !== null) {
      try {
        rmSync(this.workDir, { recursive: true, force: true })
      } catch {
        // best effort
      }
      this.workDir = null
    }
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const proc = this.proc
    if (proc === null || proc.stdin === null || proc.stdin.destroyed) {
      return Promise.reject(new AntigravityError('ACP process not running'))
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AntigravityError(`ACP timeout on ${method}: ${this.stderr.slice(-240)}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (value) => resolve((value ?? {}) as Record<string, unknown>),
        reject,
        timer,
      })
      proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private async ensureSession(access: AntigravityAccess, model: string, timeoutMs: number): Promise<string> {
    const home = access.env['HOME'] ?? ''
    if (this.proc !== null && (this.proc.exitCode !== null || this.proc.killed || this.sessionProgram !== access.program || this.sessionHome !== home)) {
      this.dispose()
    }

    if (this.proc === null) {
      const dir = mkdtempSync(join(tmpdir(), 'agent-agy-acp-'))
      this.workDir = dir
      this.sessionProgram = access.program
      this.sessionHome = home
      this.buf = ''
      this.stderr = ''
      const child = spawn(access.program, ['acp', '--stdio', '--dangerously-skip-permissions'], {
        cwd: dir,
        env: access.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.proc = child

      child.stderr?.on('data', (chunk: Buffer) => {
        if (this.stderr.length < 16_000) this.stderr += chunk.toString('utf8')
      })
      child.stdout?.on('data', (chunk: Buffer) => {
        this.buf += chunk.toString('utf8')
        let idx: number
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim()
          this.buf = this.buf.slice(idx + 1)
          if (line === '') continue
          try {
            const msg = JSON.parse(line) as Record<string, unknown>
            const id = msg['id']
            if (typeof id === 'number' && this.pending.has(id)) {
              const entry = this.pending.get(id)!
              this.pending.delete(id)
              clearTimeout(entry.timer)
              if (msg['error'] !== undefined && msg['error'] !== null) {
                const errText = typeof msg['error'] === 'string' ? msg['error'] : JSON.stringify(msg['error'])
                entry.reject(new AntigravityError(errText, { rateLimited: isAntigravityRateLimit(errText) }))
              } else {
                entry.resolve(msg['result'])
              }
            } else if (msg['method'] === 'session/update') {
              const params = msg['params'] as { update?: { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } } | undefined
              const update = params?.update
              if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
                this.collected += update.content.text
              }
            }
          } catch {
            // Ignore non-JSON lines on stdout.
          }
        }
      })

      child.once('error', (error) => {
        const err = new AntigravityError(error.message)
        for (const [, p] of this.pending) {
          clearTimeout(p.timer)
          p.reject(err)
        }
        this.pending.clear()
      })
      child.once('close', (code) => {
        if (this.proc === child) {
          const err = new AntigravityError(this.stderr.trim() || `ACP exited with code ${code}`, {
            rateLimited: isAntigravityRateLimit(this.stderr),
            code,
          })
          for (const [, p] of this.pending) {
            clearTimeout(p.timer)
            p.reject(err)
          }
          this.pending.clear()
          this.proc = null
          this.sessionId = null
          this.turnsInSession = 0
        }
      })

      const initTimeout = Math.min(20_000, timeoutMs)
      const init = await this.rpc(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-node', version: '1.0' } },
        initTimeout,
      )
      const caps = (init['agentCapabilities'] as { promptCapabilities?: { audio?: unknown } } | undefined)?.promptCapabilities
      if (caps?.audio !== true) {
        this.dispose()
        throw new AntigravityError('ACP server does not advertise inline audio capability')
      }
    }

    const maxTurns = this.options.maxTurns ?? ACP_MAX_TURNS_PER_SESSION
    if (this.sessionId === null || this.sessionModel !== model || this.turnsInSession >= maxTurns) {
      const created = await this.rpc('session/new', { cwd: this.workDir!, mcpServers: [] }, Math.min(20_000, timeoutMs))
      const sid = typeof created['sessionId'] === 'string' ? created['sessionId'] : ''
      if (sid === '') throw new AntigravityError('ACP session/new returned no sessionId')
      await this.rpc('session/set_model', { sessionId: sid, modelId: model }, Math.min(15_000, timeoutMs))
      this.sessionId = sid
      this.sessionModel = model
      this.turnsInSession = 0
    }

    return this.sessionId
  }

  async transcribeInline(input: {
    access: AntigravityAccess
    model: string
    wav: Buffer
    prompt: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<{ response: string; usage?: AntigravityUsage }> {
    const run = async (): Promise<{ response: string; usage?: AntigravityUsage }> => {
      if (input.signal?.aborted === true) throw new AntigravityError('cancelled', { code: -1 })
      let aborted = false
      const onAbort = (): void => {
        aborted = true
        this.dispose()
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const sid = await this.ensureSession(input.access, input.model, input.timeoutMs)
        this.collected = ''
        const res = await this.rpc(
          'session/prompt',
          {
            sessionId: sid,
            prompt: [
              { type: 'text', text: input.prompt },
              { type: 'audio', data: input.wav.toString('base64'), mimeType: 'audio/wav' },
            ],
          },
          input.timeoutMs,
        )
        this.turnsInSession += 1
        this.resetIdle()
        const usage = extractUsage(res)
        return { response: this.collected.trim(), ...(usage === undefined ? {} : { usage }) }
      } catch (error) {
        if (aborted) throw new AntigravityError('cancelled', { code: -1 })
        const rateLimited = error instanceof AntigravityError ? error.rateLimited : isAntigravityRateLimit(error instanceof Error ? error.message : String(error))
        if (!rateLimited) {
          // Reset potentially wedged/crashed ACP process before next attempt.
          this.dispose()
        }
        throw error instanceof AntigravityError
          ? error
          : new AntigravityError(error instanceof Error ? error.message : String(error), { rateLimited })
      } finally {
        input.signal?.removeEventListener('abort', onAbort)
      }
    }

    // Serialize turns so two concurrent audio calls never mix session/update chunks.
    const next = this.queue.then(run, run)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

export interface AntigravityCallDeps {
  access: () => AntigravityAccess | null
  quota: AntigravityQuota
  runner?: AgyRunner
  acp?: AcpAudioTransport
  log?: (message: string, fields: Record<string, unknown>) => void
  model?: string
  videoModel?: string
}

async function runIsolatedAgy(
  deps: AntigravityCallDeps,
  options: {
    kind: 'audio' | 'video'
    model: string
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
  const model = options.model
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
      deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, 'timeout', undefined, 'cli'))
      throw new AntigravityError(`Gemini AI Pro (Antigravity) timed out after ${timeoutSec}s.`, { code: output.code })
    }
    const envelope = parseAgyEnvelope(output.stdout)
    const combinedErr = [envelope.error, output.stderr, envelope.status !== 'SUCCESS' ? envelope.response : ''].filter((s) => s.trim() !== '').join(' | ')
    if (output.code !== 0 || (envelope.status !== '' && envelope.status !== 'SUCCESS')) {
      const rateLimited = isAntigravityRateLimit(combinedErr)
      if (rateLimited) deps.quota.markRateLimited(combinedErr.slice(0, 200))
      deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, rateLimited ? 'rate_limited' : 'error', envelope.usage, 'cli'))
      throw new AntigravityError(
        rateLimited ? 'Gemini AI Pro (Antigravity) reached its usage limit.' : (envelope.error || output.stderr.trim() || `agy exited with code ${output.code}`),
        { rateLimited, code: output.code },
      )
    }
    deps.log?.('Antigravity media usage', usageLogFields(options.kind, model, options.bytes, ms, 'ok', envelope.usage, 'cli'))
    return { response: envelope.response, model, ms, ...(envelope.usage === undefined ? {} : { usage: envelope.usage }) }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Transcribes 16 kHz mono PCM16 audio via `gemini-4-hydrogen-low`:
 * - Uses the warm persistent `agy acp` inline-audio session when available and WAV <= 12 MB (~2.3-4.1 s warm).
 * - Falls back cleanly to isolated one-shot `agy -p` CLI when ACP is unavailable, fails, or audio is > 12 MB.
 */
export async function transcribeWithAntigravity(
  deps: AntigravityCallDeps,
  pcm: Buffer,
  options: { names?: string[]; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AntigravityTranscriptionResult> {
  if (deps.quota.isRateLimited()) {
    throw new AntigravityError('Gemini AI Pro (Antigravity) is resting after a quota limit.', { rateLimited: true })
  }
  const access = deps.access()
  if (access === null) {
    throw new AntigravityError('Gemini AI Pro (Antigravity) is not installed or signed in on this computer.')
  }
  const wav = wavFromPcm(pcm, INPUT_RATE)
  const model = (deps.model ?? '').trim() || ANTIGRAVITY_AUDIO_MODEL
  const timeoutMs = options.timeoutMs ?? Math.max(ANTIGRAVITY_AUDIO_TIMEOUT_MS, Math.round(30_000 + (pcm.length / (INPUT_RATE * 2)) * 750))

  // Fast path: persistent warm `agy acp` inline-audio session (no CLI spawn, no tool round-trips).
  if (deps.acp !== undefined && wav.length <= ACP_INLINE_MAX_BYTES) {
    const started = Date.now()
    try {
      const acpRes = await deps.acp.transcribeInline({
        access,
        model,
        wav,
        prompt: buildTranscriptionPrompt(options.names, true),
        timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      const ms = Date.now() - started
      const parsed = parseTranscriptionJson(acpRes.response)
      deps.log?.('Antigravity media usage', usageLogFields('audio', model, wav.length, ms, 'ok', acpRes.usage, 'acp'))
      return {
        text: parsed.text,
        gloss: parsed.gloss,
        model,
        ms,
        transport: 'acp',
        ...(acpRes.usage === undefined ? {} : { usage: acpRes.usage }),
      }
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const ms = Date.now() - started
      const rateLimited = error instanceof AntigravityError && error.rateLimited
      const msg = error instanceof Error ? error.message : String(error)
      if (rateLimited) {
        deps.quota.markRateLimited(msg.slice(0, 200))
        deps.log?.('Antigravity media usage', usageLogFields('audio', model, wav.length, ms, 'rate_limited', undefined, 'acp'))
        throw error
      }
      deps.log?.('Antigravity ACP fallback to CLI', { ms, reason: msg.slice(0, 160) })
    }
  }

  // Fallback / large-file path: one-shot isolated temp folder via `agy -p`.
  const result = await runIsolatedAgy(deps, {
    kind: 'audio',
    model,
    bytes: wav.length,
    timeoutMs,
    prompt: buildTranscriptionPrompt(options.names, false),
    stage: (tempDir) => writeFileSync(join(tempDir, 'audio.wav'), wav, { mode: 0o600 }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const parsed = parseTranscriptionJson(result.response)
  return {
    text: parsed.text,
    gloss: parsed.gloss,
    model: result.model,
    ms: result.ms,
    transport: 'cli',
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
  const model =
    kind === 'video'
      ? (deps.videoModel ?? '').trim() || ANTIGRAVITY_VIDEO_MODEL
      : (deps.model ?? '').trim() || ANTIGRAVITY_AUDIO_MODEL
  const timeoutMs = options.timeoutMs ?? (kind === 'video' ? ANTIGRAVITY_VIDEO_TIMEOUT_MS : ANTIGRAVITY_AUDIO_TIMEOUT_MS)
  const result = await runIsolatedAgy(deps, {
    kind,
    model,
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
  /** Closes any warm persistent ACP session and removes its temp working dir. */
  dispose(): void
}

export function createAntigravityMedia(options: {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  homes?: () => HomeEntry[]
  runner?: AgyRunner
  acp?: AcpAudioTransport | false
  log?: (message: string, fields: Record<string, unknown>) => void
  model?: string
  videoModel?: string
  quota?: AntigravityQuota
} = {}): AntigravityMediaClient {
  const quota = options.quota ?? new AntigravityQuota()
  // Default to a persistent warm `agy acp` session when running real `agy` (unless disabled or custom CLI runner injected).
  const acp: AcpAudioTransport | undefined =
    options.acp === false
      ? undefined
      : options.acp !== undefined
        ? options.acp
        : options.runner === undefined
          ? new AgyAcpAudioSession()
          : undefined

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
    ...(acp === undefined ? {} : { acp }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.videoModel === undefined ? {} : { videoModel: options.videoModel }),
  }
  return {
    quota,
    signedIn: () => access() !== null,
    available: () => !quota.isRateLimited() && access() !== null,
    transcribe: (pcm, callOptions) => transcribeWithAntigravity(deps, pcm, callOptions),
    describeFile: (filePath, kind, callOptions) => describeMediaWithAntigravity(deps, filePath, kind, callOptions),
    dispose: () => acp?.dispose(),
  }
}
