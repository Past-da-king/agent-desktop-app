/**
 * Groq Whisper first, Gemini when the result is garbled (9 Dec 2026).
 * A fake Groq answers good and bad results; the router must keep the good one, send the bad ones (and a failing or
 * missing Groq) to the Gemini dictation model over the whole audio, and never use Groq without the person's own key.
 */
import { describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS } from '@agent/core'

import { garbledReason, GROQ_DEFAULT_MODEL, GROQ_URL, routeTranscription, transcribeWithGroq, type GroqResult } from '../src/main/voice/groq'
import { vaultGroqKey } from '../src/main/voice/keyring'
import { VoiceService } from '../src/main/voice/service'

const PCM = Buffer.alloc(16_000 * 2)
const KEY = 'gsk_test_key_not_real'

const GOOD: GroqResult = {
  text: 'Send the invoice to Londa today.',
  language: 'english',
  segments: [{ avg_logprob: -0.2, compression_ratio: 1.1, no_speech_prob: 0.01, text: 'Send the invoice to Londa today.' }],
}

/** A fetch standing in for Groq: answers `body` (or a status) and keeps what it was sent. */
function fakeGroq(answer: { body?: unknown; status?: number; throws?: boolean }) {
  const seen: Array<{ url: string; auth: string; form: FormData }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (answer.throws === true) throw new Error('offline')
    seen.push({ url: String(input), auth: String((init?.headers as Record<string, string>)['authorization']), form: init?.body as FormData })
    const status = answer.status ?? 200
    return { ok: status < 400, status, json: async () => answer.body } as unknown as Response
  }) as typeof fetch
  return { fetchImpl, seen }
}

function router(over: { body?: unknown; status?: number; throws?: boolean; key?: string | null; provider?: 'groq' | 'gemini'; signal?: AbortSignal }) {
  const groq = fakeGroq(over)
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = []
  let geminiCalls = 0
  const deps = {
    provider: over.provider ?? ('groq' as const),
    key: () => (over.key === undefined ? KEY : over.key),
    fetchImpl: groq.fetchImpl,
    gemini: async () => {
      geminiCalls += 1
      return 'from gemini'
    },
    log: (message: string, fields: Record<string, unknown>) => void logs.push({ message, fields }),
    ...(over.signal === undefined ? {} : { signal: over.signal }),
  }
  return { deps, groq, logs, geminiCalls: () => geminiCalls }
}

describe('garble check', () => {
  it('trusts a clean English result', () => {
    expect(garbledReason(GOOD)).toBeNull()
    expect(garbledReason({ ...GOOD, language: 'en' })).toBeNull()
  })
  it('is garbled when the text is empty', () => {
    expect(garbledReason({ ...GOOD, text: '   ' })).toMatch(/empty/)
  })
  it('is garbled when the mean avg_logprob is below -0.8', () => {
    const segments = [{ avg_logprob: -1.0, text: 'a' }, { avg_logprob: -0.7, text: 'b' }]
    expect(garbledReason({ ...GOOD, segments })).toMatch(/avg_logprob/)
  })
  it('keeps a mean of exactly -0.8 and above', () => {
    expect(garbledReason({ ...GOOD, segments: [{ avg_logprob: -0.8, text: 'a' }] })).toBeNull()
  })
  it('is garbled when any one segment loops (compression_ratio above 2.4)', () => {
    const segments = [{ avg_logprob: -0.1, compression_ratio: 1.2, text: 'a' }, { avg_logprob: -0.1, compression_ratio: 2.5, text: 'a a a a a' }]
    expect(garbledReason({ ...GOOD, segments })).toMatch(/compression_ratio/)
  })
  it('is garbled when no_speech_prob is above 0.6 and the segment has words', () => {
    expect(garbledReason({ ...GOOD, segments: [{ avg_logprob: -0.1, no_speech_prob: 0.7, text: 'Thank you.' }] })).toMatch(/no_speech_prob/)
    expect(garbledReason({ ...GOOD, segments: [{ avg_logprob: -0.1, no_speech_prob: 0.7, text: '' }] })).toBeNull()
  })
  it('is garbled when the language is not English (isiZulu and mixed speech)', () => {
    expect(garbledReason({ ...GOOD, language: 'shona' })).toMatch(/language shona/)
    expect(garbledReason({ ...GOOD, language: '' })).toMatch(/language/)
  })
})

describe('the Groq call', () => {
  it('asks verbose_json with the default model, no language and the key as a bearer', async () => {
    const { deps, groq } = router({ body: GOOD })
    await transcribeWithGroq(deps, PCM)
    const sent = groq.seen[0]!
    expect(sent.url).toBe(GROQ_URL)
    expect(sent.auth).toBe(`Bearer ${KEY}`)
    expect(sent.form.get('response_format')).toBe('verbose_json')
    expect(sent.form.get('model')).toBe(GROQ_DEFAULT_MODEL)
    expect(sent.form.has('language')).toBe(false)
  })
  it('uses the model chosen in settings', async () => {
    const { deps, groq } = router({ body: GOOD })
    await transcribeWithGroq(deps, PCM, { model: 'whisper-large-v3' })
    expect(groq.seen[0]!.form.get('model')).toBe('whisper-large-v3')
  })
})

describe('the router', () => {
  it('keeps a good Groq result and never calls Gemini', async () => {
    const r = router({ body: GOOD })
    const out = await routeTranscription(r.deps, PCM)
    expect(out).toEqual({ text: GOOD.text, path: 'groq' })
    expect(r.geminiCalls()).toBe(0)
  })
  it('sends the whole audio to Gemini when Groq is garbled', async () => {
    const r = router({ body: { ...GOOD, language: 'zulu' } })
    const out = await routeTranscription(r.deps, PCM)
    expect(out).toEqual({ text: 'from gemini', path: 'gemini-garbled' })
    expect(r.geminiCalls()).toBe(1)
  })
  it('falls back when Groq answers an error or cannot be reached', async () => {
    for (const over of [{ status: 429 }, { status: 500 }, { throws: true }]) {
      const r = router(over)
      expect((await routeTranscription(r.deps, PCM)).path).toBe('gemini-groq-failed')
      expect(r.geminiCalls()).toBe(1)
    }
  })
  it('tries Groq first on a long phone take and skips status text from both providers', async () => {
    const quota = '⚠ Individual quota reached. Resets in 52h27m12s.'
    const r = router({ body: { ...GOOD, text: quota } })
    const out = await routeTranscription({
      ...r.deps,
      phoneTake: true,
      antigravity: {
        available: () => true,
        transcribe: async () => {
          expect(r.groq.seen).toHaveLength(1)
          return quota
        },
      },
    }, Buffer.alloc(70 * 32_000))
    expect(out).toEqual({ text: 'from gemini', path: 'gemini-groq-failed' })
    expect(r.geminiCalls()).toBe(1)
  })
  it('quietly uses Gemini with no Groq key, without calling Groq', async () => {
    const r = router({ body: GOOD, key: null })
    expect((await routeTranscription(r.deps, PCM)).path).toBe('gemini-no-groq-key')
    expect(r.groq.seen).toHaveLength(0)
  })
  it('uses Gemini only when chosen, without calling Groq', async () => {
    const r = router({ body: GOOD, provider: 'gemini' })
    expect((await routeTranscription(r.deps, PCM)).path).toBe('gemini-chosen')
    expect(r.groq.seen).toHaveLength(0)
  })
  it('does not fall back to Groq when the configured Gemini API fails', async () => {
    const r = router({ body: GOOD, provider: 'gemini' })
    const failure = new Error('Gemini API unavailable')
    await expect(routeTranscription({ ...r.deps, gemini: async () => { throw failure } }, PCM)).rejects.toBe(failure)
    expect(r.groq.seen).toHaveLength(0)
  })
  it('does not start Gemini when the caller already gave up', async () => {
    const controller = new AbortController()
    controller.abort()
    const r = router({ throws: true, signal: controller.signal })
    await expect(routeTranscription(r.deps, PCM)).rejects.toBeDefined()
    expect(r.geminiCalls()).toBe(0)
  })
  it('logs the path taken and never the audio or the key', async () => {
    const r = router({ body: { ...GOOD, text: '' } })
    await routeTranscription(r.deps, PCM)
    const text = JSON.stringify(r.logs)
    expect(r.logs[0]!.fields['path']).toBe('gemini-garbled')
    expect(text).not.toContain(KEY)
    expect(text).not.toContain(GOOD.text)
  })
})

describe('the key is the person\'s own', () => {
  const vault = (items: Array<{ name: string; ref: string; value: string }>) => ({
    list: () => items.map(({ name, ref }) => ({ name, ref })),
    resolve: (ref: string) => {
      const item = items.find((candidate) => candidate.ref === ref)
      return item === undefined ? { error: 'none' } : { value: item.value }
    },
  })
  it('reads a Vault item named Groq, never anything built in', () => {
    expect(vaultGroqKey(vault([{ name: 'Groq API key (personal)', ref: 'groq', value: ' gsk_a ' }]), {})).toBe('gsk_a')
    expect(vaultGroqKey(vault([{ name: 'GitHub', ref: 'github', value: 'x' }]), {})).toBeNull()
    expect(vaultGroqKey(vault([]), {})).toBeNull()
  })
  it('lets a headless node carry GROQ_API_KEY instead', () => {
    expect(vaultGroqKey(vault([]), { GROQ_API_KEY: 'gsk_env' })).toBe('gsk_env')
  })
})

describe('VoiceService.transcribe (shared by the mic, the shortcut, recordings and the phone)', () => {
  function service(groqKey: string | null, provider: 'groq' | 'gemini', fetchImpl: typeof fetch) {
    const settings = { ...DEFAULT_SETTINGS, transcriptionProvider: provider }
    return new VoiceService({
      secrets: { get: () => null, set: () => undefined, delete: () => undefined },
      settings: { get: () => settings, save: () => undefined },
      store: {} as never,
      runner: {} as never,
      emit: () => undefined,
      fetchImpl,
      groqKey: () => groqKey,
    })
  }
  it('answers from Groq with no Gemini key at all', async () => {
    const groq = fakeGroq({ body: GOOD })
    const out = await service(KEY, 'groq', groq.fetchImpl).transcribe(PCM)
    expect(out).toEqual({ ok: true, text: GOOD.text })
  })
  it('with no keys at all still asks for a Gemini key', async () => {
    const groq = fakeGroq({ body: GOOD })
    const out = await service(null, 'groq', groq.fetchImpl).transcribe(PCM)
    expect(out.ok).toBe(false)
    expect(groq.seen).toHaveLength(0)
  })
  it.each([false, true])('keeps audio off Groq when Gemini is selected and fails (phone take: %s)', async (phoneTake) => {
    const groq = fakeGroq({ body: GOOD })
    const voice = service(KEY, 'gemini', groq.fetchImpl)
    expect(voice.canTranscribe()).toBe(false)
    const out = await voice.transcribe(PCM, { phoneTake })
    expect(out.ok).toBe(false)
    expect(groq.seen).toHaveLength(0)
  })
})
