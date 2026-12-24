import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS } from '@agent/core'

import { SettingsStore } from '../src/main/settings'
import { READ_ONLY_TOOLS } from '../src/main/runtime/read-only'
import { mediaDescribeTool, runMediaDescribe } from '../src/main/tools/media-describe'
import {
  ANTIGRAVITY_AUDIO_MODEL,
  ANTIGRAVITY_MEDIA_MODEL,
  ANTIGRAVITY_VIDEO_MODEL,
  AntigravityError,
  AntigravityQuota,
  createAntigravityMedia,
  describeMediaWithAntigravity,
  isAntigravityRateLimit,
  parseAgyEnvelope,
  parseMediaDescribeJson,
  parseTranscriptionJson,
  resolveAntigravityAccess,
  transcribeWithAntigravity,
  type AgyRunInput,
} from '../src/main/voice/antigravity'
import { garbledReason, LONG_AUDIO_SECONDS, mangledProperNounReason, routeTranscription, type GroqResult } from '../src/main/voice/groq'
import { VoiceService } from '../src/main/voice/service'
import { testContext } from './support'

const dirs: string[] = []
function tempDir(prefix = 'agy-media-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SHORT_PCM = Buffer.alloc(16_000 * 2 * 5) // 5 seconds
const LONG_PCM = Buffer.alloc(16_000 * 2 * (LONG_AUDIO_SECONDS + 5)) // 65 seconds
const GOOD_GROQ: GroqResult = {
  text: 'Send the updated scorecard to Alex today.',
  language: 'english',
  segments: [{ avg_logprob: -0.2, compression_ratio: 1.1, no_speech_prob: 0.01, text: 'Send the updated scorecard to Alex today.' }],
}

function fakeSignedInHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = tempDir('agy-home-')
  const binDir = join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const cfgDir = join(home, '.gemini', 'antigravity-cli')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'antigravity-oauth-token-unified'),
    JSON.stringify({ token: 'fake-oauth-token', id_token_email: 'user@example.com', tier_display_name: 'Google AI Pro' }),
  )
  return { home, env: { PATH: binDir, HOME: home } }
}

function fakeGroqFetch(body: unknown, status = 200) {
  const calls: number[] = []
  const fetchImpl = (async () => {
    calls.push(status)
    return { ok: status < 400, status, json: async () => body } as unknown as Response
  }) as typeof fetch
  return { fetchImpl, calls }
}

describe('agy output parsing', () => {
  it('parses --output-format json envelope with usage metadata', () => {
    const raw = JSON.stringify({
      conversation_id: 'conv-1',
      status: 'SUCCESS',
      response: '{"transcript":"Ngicela ukubuza uyangizwa yini?","gloss":"May I ask, can you hear me?"}\n',
      duration_seconds: 5.4,
      usage: { input_tokens: 14000, output_tokens: 600, thinking_tokens: 450, cache_read_tokens: 9000, total_tokens: 14600 },
    })
    const env = parseAgyEnvelope(raw)
    expect(env.status).toBe('SUCCESS')
    expect(env.usage).toEqual({
      inputTokens: 14000,
      outputTokens: 600,
      thinkingTokens: 450,
      cacheReadTokens: 9000,
      totalTokens: 14600,
      durationSeconds: 5.4,
      conversationId: 'conv-1',
    })
    expect(parseTranscriptionJson(env.response)).toEqual({
      text: 'Ngicela ukubuza uyangizwa yini?',
      gloss: 'May I ask, can you hear me?',
    })
  })

  it('handles noisy stdout, stream-json NDJSON, and fenced JSON responses', () => {
    const noisy = `Loading model...\n{"status":"SUCCESS","response":"\`\`\`json\\n{\\"transcript\\":\\"Hello\\",\\"gloss\\":\\"\\"}\\n\`\`\`"}`
    const env = parseAgyEnvelope(noisy)
    expect(parseTranscriptionJson(env.response)).toEqual({ text: 'Hello', gloss: '' })

    const streamed = [
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"transcript":"Sawubona",' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '"gloss":"Hello"}' } }),
      JSON.stringify({ event: 'result', status: 'SUCCESS' }),
    ].join('\n')
    const env2 = parseAgyEnvelope(streamed)
    expect(parseTranscriptionJson(env2.response)).toEqual({ text: 'Sawubona', gloss: 'Hello' })

    expect(
      parseMediaDescribeJson('```json\n{"transcript":"Hi","gloss":"","visualSummary":"Blue sky","summary":"A clip."}\n```'),
    ).toEqual({ transcript: 'Hi', gloss: '', visualSummary: 'Blue sky', summary: 'A clip.' })
  })
})

describe('Antigravity isolated runner, usage logging and quota cooldown', () => {
  it('runs agy in a temp folder containing ONLY audio.wav, logs usage and cleans up', async () => {
    const seen: Array<{ input: AgyRunInput; files: string[] }> = []
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = []
    const quota = new AntigravityQuota()
    const result = await transcribeWithAntigravity(
      {
        access: () => ({ program: '/usr/local/bin/agy', env: { PATH: '/usr/local/bin' }, email: 'u@e.com', plan: 'Google AI Pro' }),
        quota,
        log: (message, fields) => void logs.push({ message, fields }),
        runner: async (input) => {
          seen.push({ input, files: readdirSync(input.cwd) })
          return {
            code: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              response: JSON.stringify({ transcript: 'Testing, ngicela ukubuza.', gloss: 'Testing, may I ask.' }),
              usage: { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 },
            }),
            stderr: '',
            timedOut: false,
          }
        },
      },
      SHORT_PCM,
      { names: ['AcmeCorp', 'Northwind'] },
    )

    expect(result.text).toBe('Testing, ngicela ukubuza.')
    expect(result.gloss).toBe('Testing, may I ask.')
    expect(result.model).toBe(ANTIGRAVITY_AUDIO_MODEL)
    expect(ANTIGRAVITY_AUDIO_MODEL).toBe('gemini-4-hydrogen-low')
    expect(ANTIGRAVITY_VIDEO_MODEL).toBe('gemini-4-hydrogen-medium')
    expect(result.model).toBe(ANTIGRAVITY_MEDIA_MODEL)
    expect(result.usage?.totalTokens).toBe(1280)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.files).toEqual(['audio.wav'])
    expect(seen[0]!.input.args).toContain('--model')
    expect(seen[0]!.input.args).toContain(ANTIGRAVITY_MEDIA_MODEL)
    expect(seen[0]!.input.args).toContain('--output-format')
    expect(seen[0]!.input.args).toContain('json')
    expect(seen[0]!.input.args).toContain('--dangerously-skip-permissions')
    expect(existsSync(seen[0]!.input.cwd)).toBe(false)
    expect(logs.some((l) => l.message === 'Antigravity media usage' && l.fields['totalTokens'] === 1280 && l.fields['status'] === 'ok')).toBe(true)
  })

  it('detects rate limits, enters cooldown, and cleans up temp folder on error', async () => {
    let cwdSeen = ''
    let now = 1_000_000
    const quota = new AntigravityQuota(() => now)
    expect(isAntigravityRateLimit('Error: 429 Resource exhausted quota exceeded')).toBe(true)

    await expect(
      transcribeWithAntigravity(
        {
          access: () => ({ program: '/usr/local/bin/agy', env: {}, email: '', plan: '' }),
          quota,
          runner: async (input) => {
            cwdSeen = input.cwd
            return { code: 1, stdout: '', stderr: 'Error 429: usage limit reached', timedOut: false }
          },
        },
        SHORT_PCM,
      ),
    ).rejects.toMatchObject({ rateLimited: true })

    expect(existsSync(cwdSeen)).toBe(false)
    expect(quota.isRateLimited()).toBe(true)
    // Immediate cooldown refusal without invoking runner again
    let ranAgain = false
    await expect(
      transcribeWithAntigravity(
        {
          access: () => ({ program: '/usr/local/bin/agy', env: {}, email: '', plan: '' }),
          quota,
          runner: async () => {
            ranAgain = true
            return { code: 0, stdout: '{}', stderr: '', timedOut: false }
          },
        },
        SHORT_PCM,
      ),
    ).rejects.toMatchObject({ rateLimited: true })
    expect(ranAgain).toBe(false)
  })

  it('discovers agy generically via PATH/HOME and hides it when signed out', () => {
    const empty = tempDir('agy-empty-')
    expect(resolveAntigravityAccess({ env: { PATH: '' }, home: empty, platform: 'linux' })).toBeNull()

    const signed = fakeSignedInHome()
    const found = resolveAntigravityAccess({ env: signed.env, home: signed.home, platform: 'linux' })
    expect(found).not.toBeNull()
    expect(found?.email).toBe('user@example.com')
    expect(found?.plan).toBe('Google AI Pro')
  })
})

describe('enhanced garble heuristics and smart routing', () => {
  it('flags garbled isiZulu Groq output, repetition loops, and non-Latin hallucinations', () => {
    // Real garbled Groq transcript of isiZulu voice note b46698d1
    expect(
      garbledReason({
        ...GOOD_GROQ,
        text: "It's in test, a lot of bulls that we are in Gizwa in imagine, I kill my sis, so if go croc, oh, it's croc, I ish,",
      }),
    ).not.toBeNull()

    // Real Whisper repetition loop
    expect(
      garbledReason({
        ...GOOD_GROQ,
        text: "My guy, what's up, what's up, what's up, what's up, what's up, have we built the app?",
      }),
    ).toMatch(/repeated phrase loop/)

    // Non-Latin hallucination while claiming English
    expect(garbledReason({ ...GOOD_GROQ, text: 'Hello привет world' })).toMatch(/non-latin/)

    // Single bad segment inside an otherwise okay clip
    expect(
      garbledReason({
        ...GOOD_GROQ,
        segments: [
          { avg_logprob: -0.1, text: 'Hello my friend this is clear.' },
          { avg_logprob: -1.05, text: 'garbled non english segment here' },
        ],
      }),
    ).toMatch(/segment avg_logprob/)

    // Clean English with normal speech emphasis ("cool, cool, cool") stays clean
    expect(garbledReason({ ...GOOD_GROQ, text: 'This is cool, cool, cool. I like how everything looks now.' })).toBeNull()
  })

  it('smart routing (default): fast Groq on clean short English, Antigravity on garbled or >60s audio', async () => {
    const agyCalls: number[] = []
    const geminiCalls: number[] = []
    const groqGood = fakeGroqFetch(GOOD_GROQ)

    // 1. Clean short English -> Groq only
    const out1 = await routeTranscription(
      {
        provider: 'groq',
        key: () => 'gsk_test',
        fetchImpl: groqGood.fetchImpl,
        antigravity: { available: () => true, transcribe: async () => (agyCalls.push(1), 'from agy') },
        gemini: async () => (geminiCalls.push(1), 'from gemini'),
      },
      SHORT_PCM,
    )
    expect(out1).toEqual({ text: GOOD_GROQ.text, path: 'groq' })
    expect(agyCalls).toHaveLength(0)
    expect(geminiCalls).toHaveLength(0)

    // 2. Garbled isiZulu -> re-transcribed with Antigravity
    const groqGarbled = fakeGroqFetch({
      ...GOOD_GROQ,
      text: "It's in test, a lot of bulls that we are in Gizwa in imagine, I kill my sis, so if go croc, oh, it's croc, I ish,",
    })
    const out2 = await routeTranscription(
      {
        provider: 'groq',
        key: () => 'gsk_test',
        fetchImpl: groqGarbled.fetchImpl,
        antigravity: { available: () => true, transcribe: async () => (agyCalls.push(1), 'Testing, ngicela ukubuza uyangizwa yini?') },
        gemini: async () => (geminiCalls.push(1), 'from gemini'),
      },
      SHORT_PCM,
    )
    expect(out2).toEqual({ text: 'Testing, ngicela ukubuza uyangizwa yini?', path: 'antigravity-garbled' })
    expect(agyCalls).toHaveLength(1)
    expect(geminiCalls).toHaveLength(0)

    // 3. Long audio (> 60 s) -> routes straight to Antigravity without Groq
    const groqLong = fakeGroqFetch(GOOD_GROQ)
    const out3 = await routeTranscription(
      {
        provider: 'groq',
        key: () => 'gsk_test',
        fetchImpl: groqLong.fetchImpl,
        antigravity: { available: () => true, transcribe: async () => (agyCalls.push(1), 'long note from agy') },
        gemini: async () => (geminiCalls.push(1), 'from gemini'),
      },
      LONG_PCM,
    )
    expect(out3).toEqual({ text: 'long note from agy', path: 'antigravity-long' })
    expect(groqLong.calls).toHaveLength(0)
    expect(geminiCalls).toHaveLength(0)
  })

  it('falls back to Gemini API or Groq when Antigravity is rate-limited', async () => {
    const quota = new AntigravityQuota()
    quota.markRateLimited('429 quota')

    // Direct antigravity mode -> falls back to Gemini API
    const outGemini = await routeTranscription(
      {
        provider: 'antigravity',
        key: () => 'gsk_test',
        fetchImpl: fakeGroqFetch(GOOD_GROQ).fetchImpl,
        antigravity: { available: () => !quota.isRateLimited(), transcribe: async () => 'never' },
        hasGeminiKey: () => true,
        gemini: async () => 'from gemini fallback',
      },
      SHORT_PCM,
    )
    expect(outGemini).toEqual({ text: 'from gemini fallback', path: 'gemini-antigravity-fallback' })

    // Direct antigravity mode with no Gemini key -> falls back to Groq
    const outGroq = await routeTranscription(
      {
        provider: 'antigravity',
        key: () => 'gsk_test',
        fetchImpl: fakeGroqFetch(GOOD_GROQ).fetchImpl,
        antigravity: { available: () => !quota.isRateLimited(), transcribe: async () => 'never' },
        hasGeminiKey: () => false,
        gemini: async () => {
          throw new Error('no gemini key')
        },
      },
      SHORT_PCM,
    )
    expect(outGroq).toEqual({ text: GOOD_GROQ.text, path: 'groq-antigravity-fallback' })
  })

  it('persists transcriptionProvider = antigravity in SettingsStore and exposes antigravityAvailable in dictationModels', async () => {
    const dir = tempDir('agy-settings-')
    const store = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test-host' })
    expect(store.get().transcriptionProvider).toBe('groq')
    store.save({ transcriptionProvider: 'antigravity' })
    expect(new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test-host' }).get().transcriptionProvider).toBe('antigravity')

    const signed = fakeSignedInHome()
    const agySigned = createAntigravityMedia({ env: signed.env, home: signed.home, platform: 'linux' })
    const agySignedOut = createAntigravityMedia({ env: { PATH: '' }, home: tempDir('empty-'), platform: 'linux' })

    const makeVoice = (antigravity: ReturnType<typeof createAntigravityMedia>) =>
      new VoiceService({
        secrets: { get: () => null, set: () => undefined, delete: () => undefined },
        settings: { get: () => ({ ...DEFAULT_SETTINGS, transcriptionProvider: 'groq' }), save: () => undefined },
        store: {} as never,
        runner: {} as never,
        emit: () => undefined,
        antigravity,
      })

    expect((await makeVoice(agySigned).dictationModels()).antigravityAvailable).toBe(true)
    expect(makeVoice(agySigned).canTranscribe()).toBe(true)
    expect((await makeVoice(agySignedOut).dictationModels()).antigravityAvailable).toBeUndefined()
    expect(makeVoice(agySignedOut).canTranscribe()).toBe(false)
  })
})

describe('media_describe tool (video and audio understanding)', () => {
  it('is marked read-only', () => {
    expect(READ_ONLY_TOOLS.has('media_describe')).toBe(true)
  })

  it('watches an mp4 via agy in an isolated temp dir and returns transcript + visualSummary', async () => {
    const dir = tempDir('agy-vid-')
    const mp4 = join(dir, 'clip.mp4')
    writeFileSync(mp4, Buffer.from('fake-mp4-bytes'))
    writeFileSync(join(dir, 'secret-sibling.txt'), 'must not be visible to agy')

    let stagedFiles: string[] = []
    let stagedDir = ''
    const signed = fakeSignedInHome()
    const agy = createAntigravityMedia({
      env: signed.env,
      home: signed.home,
      platform: 'linux',
      runner: async (input) => {
        stagedDir = input.cwd
        stagedFiles = readdirSync(input.cwd)
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            response: JSON.stringify({
              transcript: 'Libras are not indecisive.',
              gloss: '',
              visualSummary: 'Pastel butterfly mascot and golden scales.',
              summary: 'Astrology short about Libra.',
            }),
            usage: { input_tokens: 9000, output_tokens: 200, total_tokens: 9200 },
          }),
          stderr: '',
          timedOut: false,
        }
      },
    })

    const tool = mediaDescribeTool({ antigravity: agy })
    const raw = await tool.run({ path: mp4 }, testContext())
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed['provider']).toBe('antigravity')
    expect(parsed['kind']).toBe('video')
    expect(parsed['transcript']).toBe('Libras are not indecisive.')
    expect(parsed['visualSummary']).toBe('Pastel butterfly mascot and golden scales.')
    expect(parsed['summary']).toBe('Astrology short about Libra.')
    expect(stagedFiles).toEqual(['media.mp4'])
    expect(existsSync(stagedDir)).toBe(false)
  })

  it('falls back to Gemini API on video and Groq on audio when agy is rate-limited', async () => {
    const dir = tempDir('agy-fb-')
    const mp4 = join(dir, 'clip.mp4')
    const wav = join(dir, 'note.wav')
    writeFileSync(mp4, Buffer.from('fake-mp4'))
    writeFileSync(wav, Buffer.from('fake-wav'))

    const quota = new AntigravityQuota()
    const signed = fakeSignedInHome()
    const agy = createAntigravityMedia({
      env: signed.env,
      home: signed.home,
      platform: 'linux',
      quota,
      runner: async () => ({ code: 1, stdout: '', stderr: '429 rate limit exceeded', timedOut: false }),
    })

    // Video hits agy 429 -> marks cooldown -> falls back to Gemini API
    const videoRes = await runMediaDescribe(
      {
        antigravity: agy,
        geminiDescribe: async () => ({
          model: 'gemini-3.1-flash-lite',
          text: JSON.stringify({ transcript: 'Video speech', gloss: '', visualSummary: 'Red car', summary: 'A red car.' }),
        }),
      },
      mp4,
    )
    expect(videoRes.ok).toBe(true)
    if (videoRes.ok) {
      expect(videoRes.data.provider).toBe('gemini')
      expect(videoRes.data.visualSummary).toBe('Red car')
    }
    expect(quota.isRateLimited()).toBe(true)

    // Audio with agy in cooldown and no Gemini key -> falls back to Groq Whisper
    const groq = fakeGroqFetch(GOOD_GROQ)
    const audioRes = await runMediaDescribe(
      {
        antigravity: agy,
        geminiDescribe: async () => null,
        groqKey: () => 'gsk_test',
        fetchImpl: groq.fetchImpl,
      },
      wav,
    )
    expect(audioRes.ok).toBe(true)
    if (audioRes.ok) {
      expect(audioRes.data.provider).toBe('groq')
      expect(audioRes.data.transcript).toBe(GOOD_GROQ.text)
    }
  })

  it('keeps media files off Groq when Gemini transcription is selected', async () => {
    const wav = join(tempDir('agy-gemini-only-'), 'note.wav')
    writeFileSync(wav, Buffer.from('fake-wav'))
    const agy = createAntigravityMedia({ env: { PATH: '' }, home: tempDir('agy-empty-'), platform: 'linux' })
    const groq = fakeGroqFetch(GOOD_GROQ)
    const result = await runMediaDescribe({
      antigravity: agy,
      geminiDescribe: async () => null,
      transcriptionProvider: () => 'gemini',
      groqKey: () => 'gsk_test',
      fetchImpl: groq.fetchImpl,
    }, wav)
    expect(result.ok).toBe(false)
    expect(groq.calls).toHaveLength(0)
  })

  it('rejects relative paths, missing files, and unsupported file types cleanly', async () => {
    const dir = tempDir('agy-err-')
    const txt = join(dir, 'readme.txt')
    writeFileSync(txt, 'hello')
    const agy = createAntigravityMedia({ env: { PATH: '' }, home: dir, platform: 'linux' })
    expect((await runMediaDescribe({ antigravity: agy }, 'clip.mp4')).ok).toBe(false)
    expect((await runMediaDescribe({ antigravity: agy }, join(dir, 'missing.mp4'))).ok).toBe(false)
    expect((await runMediaDescribe({ antigravity: agy }, txt)).ok).toBe(false)

    // Also prove describeMediaWithAntigravity rejects cleanly when agy unavailable
    await expect(describeMediaWithAntigravity({ access: () => null, quota: new AntigravityQuota() }, txt, 'audio')).rejects.toThrow(/not installed or signed in/i)
  })
})

describe('ACP persistent inline-audio transport and proper-noun mangling detection', () => {
  it('uses warm ACP inline audio first, logs cached tokens, and falls back to CLI on ACP failure', async () => {
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = []
    const acpCalls: string[] = []
    const cliCalls: string[] = []
    const quota = new AntigravityQuota()
    const access = () => ({ program: '/usr/local/bin/agy', env: {}, email: 'u@e.com', plan: 'Google AI Pro' })

    // 1. ACP succeeds directly with inline audio (no CLI spawned)
    const okRes = await transcribeWithAntigravity(
      {
        access,
        quota,
        log: (m, f) => void logs.push({ message: m, fields: f }),
        acp: {
          transcribeInline: async ({ model, wav }) => {
            acpCalls.push(`${model}:${wav.length}`)
            return {
              response: JSON.stringify({ transcript: 'Ngicela ukubuza uyangizwa yini?', gloss: 'May I ask, can you hear me?' }),
              usage: { inputTokens: 2900, outputTokens: 200, cacheReadTokens: 9400, totalTokens: 12500 },
            }
          },
          dispose: () => undefined,
        },
        runner: async () => {
          cliCalls.push('cli')
          return { code: 0, stdout: '{}', stderr: '', timedOut: false }
        },
      },
      SHORT_PCM,
    )
    expect(okRes.transport).toBe('acp')
    expect(okRes.model).toBe('gemini-4-hydrogen-low')
    expect(okRes.text).toBe('Ngicela ukubuza uyangizwa yini?')
    expect(acpCalls).toHaveLength(1)
    expect(cliCalls).toHaveLength(0)
    expect(logs.some((l) => l.message === 'Antigravity media usage' && l.fields['transport'] === 'acp' && l.fields['cacheReadTokens'] === 9400)).toBe(true)

    // 2. Non-rate-limit ACP failure transparently falls back to CLI
    const fbRes = await transcribeWithAntigravity(
      {
        access,
        quota,
        log: (m, f) => void logs.push({ message: m, fields: f }),
        acp: {
          transcribeInline: async () => {
            throw new AntigravityError('ACP pipe broke')
          },
          dispose: () => undefined,
        },
        runner: async () => {
          cliCalls.push('cli-fallback')
          return {
            code: 0,
            stdout: JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ transcript: 'From CLI fallback', gloss: '' }) }),
            stderr: '',
            timedOut: false,
          }
        },
      },
      SHORT_PCM,
    )
    expect(fbRes.transport).toBe('cli')
    expect(fbRes.text).toBe('From CLI fallback')
    expect(cliCalls).toEqual(['cli-fallback'])

    // 3. ACP rate-limit enters cooldown immediately and does NOT retry via CLI
    await expect(
      transcribeWithAntigravity(
        {
          access,
          quota,
          acp: {
            transcribeInline: async () => {
              throw new AntigravityError('429 quota exceeded', { rateLimited: true })
            },
            dispose: () => undefined,
          },
          runner: async () => {
            cliCalls.push('should-not-run')
            return { code: 0, stdout: '{}', stderr: '', timedOut: false }
          },
        },
        SHORT_PCM,
      ),
    ).rejects.toMatchObject({ rateLimited: true })
    expect(quota.isRateLimited()).toBe(true)
    expect(cliCalls).toEqual(['cli-fallback'])
  })

  it('catches mangled proper nouns from memory/contacts and re-transcribes via Antigravity', async () => {
    const names = ['Vuyisani', 'Mthashana', 'Phumzile Motau', 'Siphelele', 'Mokoena', 'Ruan Palvie', 'Northwind']

    // Direct phonetic / spelling near-misses
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'Draft a follow up to Vuisani please.' }, names)).toMatch(/Vuisani.*Vuyisani/)
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'Check the Natasha MoU status.' }, names)).toMatch(/Natasha.*Mthashana/)
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'Send the file to Pumzile today.' }, names)).toMatch(/Pumzile.*Phumzile/)
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'Call Mo Kena this afternoon.' }, names)).toMatch(/Mo Kena.*Mokoena/)

    // Unknown mid-sentence proper noun in lower-confidence segment
    expect(
      mangledProperNounReason(
        {
          ...GOOD_GROQ,
          text: 'Ask Fabridge to check the build.',
          segments: [{ avg_logprob: -0.55, text: 'Ask Fabridge to check the build.' }],
        },
        names,
      ),
    ).toMatch(/uncertain proper noun "Fabridge"/)

    // Exact known names and ordinary English stay fast on Groq
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'Inform Ruan about PR 42 and send the PDF to Phumzile.' }, names)).toBeNull()
    expect(mangledProperNounReason({ ...GOOD_GROQ, text: 'This looks great, send it on Monday via Slack.' }, names)).toBeNull()

    // End-to-end router check: Groq mangles "Vuisani" -> smart router re-runs on Antigravity
    const groqMangled = fakeGroqFetch({ ...GOOD_GROQ, text: 'Can you draft a follow up to Vuisani please.' })
    const out = await routeTranscription(
      {
        provider: 'groq',
        key: () => 'gsk_test',
        fetchImpl: groqMangled.fetchImpl,
        names,
        antigravity: { available: () => true, transcribe: async () => 'Can you draft a follow up to Vuyisani please.' },
        gemini: async () => 'from gemini',
      },
      SHORT_PCM,
    )
    expect(out).toEqual({ text: 'Can you draft a follow up to Vuyisani please.', path: 'antigravity-garbled' })
  })
})
