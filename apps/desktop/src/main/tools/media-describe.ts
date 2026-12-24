/**
 * media_describe: understand a local video or audio file (transcript + visual summary).
 *
 * Uses Gemini AI Pro via the Antigravity CLI (`agy`) first, logging usage and respecting rate-limit
 * cooldowns, with automatic fallback to the Gemini API (video & audio) and Groq Whisper (audio).
 */
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute } from 'node:path'

import { schema, str, type Tool } from '@agent/core'

import { cleanPath } from '../media/shown'
import {
  AntigravityError,
  buildMediaDescribePrompt,
  parseMediaDescribeJson,
  type AntigravityMediaClient,
} from '../voice/antigravity'
import { GROQ_DEFAULT_MODEL, transcribeAudioBufferWithGroq } from '../voice/groq'

const MAX_MEDIA_BYTES = 200 * 1024 * 1024
const MAX_GROQ_BYTES = 25 * 1024 * 1024

async function videoAudio(path: string, signal?: AbortSignal): Promise<Buffer> {
  const timeout = AbortSignal.timeout(45_000)
  const deadline = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const ffmpeg = spawn('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', 'mov,matroska,avi,mpeg,mpegts', '-i', path,
    '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-f', 'mp3', 'pipe:1',
  ], { signal: deadline, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const completed = new Promise<number | null>((resolve, reject) => {
    ffmpeg.once('error', reject)
    ffmpeg.once('close', resolve)
  })
  const output = async (): Promise<Buffer> => {
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of ffmpeg.stdout) {
      size += chunk.length
      if (size >= MAX_GROQ_BYTES) throw new Error('Extracted audio exceeds the Groq upload limit.')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  }
  try {
    const [code, audio] = await Promise.all([completed, output()])
    if (code !== 0 || audio.length === 0) throw new Error('Could not extract the video audio track.')
    return audio
  } finally {
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill()
  }
}

const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
}

const AUDIO_MIME: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
  '.wma': 'audio/x-ms-wma',
}

export function classifyMediaFile(filePath: string): { kind: 'video' | 'audio'; mime: string } | null {
  const ext = extname(filePath).toLowerCase()
  if (ext in VIDEO_MIME) return { kind: 'video', mime: VIDEO_MIME[ext]! }
  if (ext in AUDIO_MIME) return { kind: 'audio', mime: AUDIO_MIME[ext]! }
  return null
}

export interface MediaDescribeDeps {
  antigravity: AntigravityMediaClient
  /** Gemini API fallback for both video and audio when `agy` is unavailable or rate-limited. */
  geminiDescribe?: (bytes: Buffer, mimeType: string, prompt: string, signal?: AbortSignal) => Promise<{ text: string; model: string } | null>
  /** Groq Whisper fallback for audio files and video soundtracks when both `agy` and Gemini API are unavailable. */
  transcriptionProvider?: () => 'groq' | 'antigravity' | 'gemini'
  groqKey?: () => string | null
  groqModel?: () => string
  fetchImpl?: typeof fetch
  log?: (message: string, fields: Record<string, unknown>) => void
}

export interface MediaDescribeOutput {
  file: string
  kind: 'video' | 'audio'
  provider: 'antigravity' | 'gemini' | 'groq'
  model: string
  summary: string
  visualSummary: string
  transcript: string
  gloss?: string
}

export async function runMediaDescribe(
  deps: MediaDescribeDeps,
  rawPath: string,
  focus?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; data: MediaDescribeOutput } | { ok: false; error: string }> {
  const path = cleanPath(rawPath)
  if (path === '' || !isAbsolute(path)) {
    return { ok: false, error: 'media_describe needs the full absolute path of a video or audio file on this computer.' }
  }
  const media = classifyMediaFile(path)
  if (media === null) {
    return {
      ok: false,
      error: `Unsupported media file type "${extname(path) || '(none)'}". Supported video: mp4, mov, webm, mkv, avi, m4v, 3gp. Supported audio: wav, mp3, m4a, ogg, opus, flac, aac.`,
    }
  }
  let size: number
  try {
    const info = statSync(path)
    if (!info.isFile()) return { ok: false, error: `${path} is not a file.` }
    size = info.size
  } catch {
    return { ok: false, error: `There is no file at ${path}.` }
  }
  if (size === 0) return { ok: false, error: `The file at ${path} is empty.` }
  if (size > MAX_MEDIA_BYTES) {
    return { ok: false, error: `The file is too large (${Math.round(size / (1024 * 1024))} MB; limit is ${MAX_MEDIA_BYTES / (1024 * 1024)} MB).` }
  }

  const name = basename(path)
  const errors: string[] = []

  // 1. Primary: Gemini AI Pro via Antigravity CLI (`agy`)
  if (deps.antigravity.available()) {
    try {
      const result = await deps.antigravity.describeFile(path, media.kind, {
        ...(focus === undefined ? {} : { prompt: focus }),
        ...(signal === undefined ? {} : { signal }),
      })
      return {
        ok: true,
        data: {
          file: name,
          kind: media.kind,
          provider: 'antigravity',
          model: result.model,
          summary: result.summary,
          visualSummary: result.visualSummary,
          transcript: result.transcript,
          ...(result.gloss !== '' ? { gloss: result.gloss } : {}),
        },
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      const rateLimited = error instanceof AntigravityError && error.rateLimited
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`antigravity: ${message}`)
      deps.log?.('media_describe fallback', { from: 'antigravity', kind: media.kind, bytes: size, rateLimited, reason: message.slice(0, 160) })
    }
  } else if (deps.antigravity.quota.isRateLimited()) {
    errors.push('antigravity: rate-limited (in cooldown)')
  }

  // 2. Fallback: Gemini API (supports both video and audio)
  if (deps.geminiDescribe !== undefined) {
    try {
      const bytes = readFileSync(path)
      const prompt = buildMediaDescribePrompt(name, media.kind, focus)
      const started = Date.now()
      const gemini = await deps.geminiDescribe(bytes, media.mime, prompt, signal)
      if (gemini !== null) {
        const parsed = parseMediaDescribeJson(gemini.text)
        deps.log?.('media_describe fallback succeeded', { provider: 'gemini', model: gemini.model, kind: media.kind, bytes: size, ms: Date.now() - started })
        return {
          ok: true,
          data: {
            file: name,
            kind: media.kind,
            provider: 'gemini',
            model: gemini.model,
            summary: parsed.summary,
            visualSummary: parsed.visualSummary,
            transcript: parsed.transcript,
            ...(parsed.gloss !== '' ? { gloss: parsed.gloss } : {}),
          },
        }
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      errors.push(`gemini: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 3. Groq Whisper can transcribe the audio track even when visual understanding is unavailable.
  const groqKey = deps.transcriptionProvider?.() === 'gemini' ? null : deps.groqKey?.() ?? null
  if (groqKey !== null && groqKey.trim() !== '') {
    try {
      const video = media.kind === 'video'
      const bytes = video ? await videoAudio(path, signal) : readFileSync(path)
      const model = deps.groqModel?.().trim() || GROQ_DEFAULT_MODEL
      const started = Date.now()
      const groq = await transcribeAudioBufferWithGroq(
        { key: () => groqKey, ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }) },
        bytes,
        video ? `${name}.mp3` : name,
        video ? 'audio/mpeg' : media.mime,
        { model, ...(signal === undefined ? {} : { signal }) },
      )
      deps.log?.('media_describe fallback succeeded', { provider: 'groq', model, kind: media.kind, bytes: size, ms: Date.now() - started })
      return {
        ok: true,
        data: {
          file: name,
          kind: media.kind,
          provider: 'groq',
          model,
          summary: groq.text
            ? (video ? 'Video soundtrack transcribed via Groq. Visual analysis was unavailable.' : 'Audio transcribed via Groq Whisper fallback.')
            : 'No speech detected in audio.',
          visualSummary: '',
          transcript: groq.text,
        },
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      errors.push(`groq: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const detail = errors.length > 0 ? ` (${errors.join('; ')})` : ''
  return {
    ok: false,
    error: `Could not inspect ${name}: sign in to Gemini AI Pro (Antigravity) or add a Gemini key in Settings${detail}.`,
  }
}

export function mediaDescribeTool(deps: MediaDescribeDeps): Tool {
  return {
    spec: {
      name: 'media_describe',
      description:
        'Watch a video or listen to an audio file on this computer and return a verbatim transcript (keeping isiZulu and other languages as spoken, with an optional English gloss) plus a visual summary and overall summary. Use for videos or voice notes from Slack, WhatsApp, the phone, or disk. Backed by Gemini AI Pro (Antigravity) with Gemini API / Groq fallback.',
      schema: schema(['path'], {
        path: str('Full absolute path to the video or audio file on this computer'),
        prompt: str('Optional specific question or focus for the video or audio'),
      }),
    },
    run: async (input, ctx) => {
      const path = typeof input['path'] === 'string' ? input['path'] : ''
      const prompt = typeof input['prompt'] === 'string' ? input['prompt'] : undefined
      const result = await runMediaDescribe(deps, path, prompt, ctx.signal)
      if (!result.ok) return result.error
      return JSON.stringify(result.data, null, 2)
    },
  }
}
