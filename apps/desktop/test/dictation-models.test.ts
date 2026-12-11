/**
 * The dictation picker lists what Google offers the voice key (9 Dec 2026), so gemini-4-hydrogen and any later model
 * show up without a new build. These pin the filter and order, the session cache and fallback, that a listed id is
 * saved, and that a chosen model Google no longer serves hands the audio to the speech model instead of failing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, DICTATION_MODELS, isDictationModelId, type Settings } from '@agent/core'

import { SettingsStore } from '../src/main/settings'
import { DEFAULT_CHOICE, SPEECH_MODEL, dictationModelsFrom, listDictationModels, transcribe, type ModelChoice } from '../src/main/voice/gemini'
import { VoiceService } from '../src/main/voice/service'

/** What the key listed on 9 Dec 2026 (trimmed), with Google's own names and methods. */
const LISTED = [
  ['gemini-2.5-flash-preview-tts', 'Gemini 2.5 Flash Preview TTS', ['generateContent']],
  ['gemini-flash-latest', 'Gemini Flash Latest', ['generateContent']],
  ['gemini-2.5-pro', 'Gemini 2.5 Pro', ['generateContent']],
  ['gemini-2.5-flash', 'Gemini 2.5 Flash', ['generateContent']],
  ['gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite', ['generateContent']],
  ['gemini-2.5-flash-image', 'Nano Banana', ['generateContent']],
  ['gemini-3-flash-preview', 'Gemini 3 Flash Preview', ['generateContent']],
  ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview', ['generateContent']],
  ['gemini-3.1-pro-preview-customtools', 'Gemini 3.1 Pro Preview Custom Tools', ['generateContent']],
  ['gemini-3.1-flash-lite-preview', 'Gemini 3.1 Flash Lite Preview', ['generateContent']],
  ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite', ['generateContent']],
  ['gemini-3.1-flash-lite-image', 'Nano Banana 2 Lite', ['generateContent']],
  ['gemini-3.5-flash', 'Gemini 3.5 Flash', ['generateContent']],
  ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite', ['generateContent']],
  ['gemini-3.5-transcribe', 'Gemini 3.5 Transcribe', ['generateContent', 'countTokens']],
  ['gemini-3.6-flash', 'Gemini 3.6 Flash', ['generateContent']],
  ['gemini-3.8-flash', 'Gemini 3.8 Flash', ['generateContent']],
  ['gemini-4-argon', 'Gemini 4 Argon', ['generateContent']],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', ['generateContent', 'countTokens', 'batchGenerateContent']],
  ['gemini-3.8-flash-tts', 'Gemini 3.8 Flash TTS', ['generateContent']],
  ['gemini-robotics-er-2-preview', 'Gemini Robotics-ER 2 Preview', ['generateContent']],
  ['gemini-embedding-2', 'Gemini Embedding 2', ['embedContent']],
  ['gemini-3.5-transcribe-live', 'Gemini 3.5 Transcribe Live', ['bidiGenerateContent']],
  ['gemini-2.5-flash-native-audio-latest', 'Gemini 2.5 Flash Native Audio Latest', ['bidiGenerateContent']],
  ['gemini-3.8-live', 'Gemini 3.8 Live', ['bidiGenerateContent']],
  ['gemini-4-live-translate', 'Gemini 4 Live Translate', ['bidiGenerateContent']],
].map(([id, displayName, methods]) => ({ name: `models/${id as string}`, displayName, supportedGenerationMethods: methods }))

function listFetch(status = 200, body: unknown = { models: LISTED }) {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('dictationModelsFrom', () => {
  it('keeps the speech models and the general pro / flash / flash-lite models, speech first, then newest', () => {
    const ids = dictationModelsFrom(LISTED).map((model) => model.id)
    expect(ids).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.5-transcribe',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.1-pro-preview',
      'gemini-3.1-flash-lite-preview',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
    ])
  })

  it('leaves out speech generation, live, image, embedding, robotics, translate and native audio models', () => {
    const ids = dictationModelsFrom(LISTED).map((model) => model.id)
    for (const id of ids) expect(id).not.toMatch(/tts|live|image|embedding|robotics|translate|native-audio|customtools/)
    expect(ids).not.toContain('gemini-flash-latest')
    expect(ids).not.toContain('gemini-4-argon')
  })

  it("uses Google's own name as the label, and skips a model that cannot generateContent", () => {
    const models = dictationModelsFrom([
      { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-9-transcribe', displayName: 'Gemini 9 Transcribe', supportedGenerationMethods: ['countTokens'] },
      { name: 'models/gemini-5.0-flash' },
      { name: 42 },
    ])
    expect(models).toEqual([
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
      { id: 'gemini-5.0-flash', label: 'gemini-5.0-flash' },
    ])
  })
})

describe('listDictationModels', () => {
  it("asks Google's model list with the voice key", async () => {
    const { fetchImpl, calls } = listFetch()
    const models = await listDictationModels({ key: () => 'k', fetchImpl })
    expect(calls[0]).toContain('/v1beta/models?pageSize=1000')
    expect(models?.[0]).toEqual({ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' })
  })

  it('gives null with no key, a refusal or no network, so the caller falls back', async () => {
    expect(await listDictationModels({ key: () => null, fetchImpl: listFetch().fetchImpl })).toBeNull()
    expect(await listDictationModels({ key: () => 'k', fetchImpl: listFetch(403, { error: { message: 'no' } }).fetchImpl })).toBeNull()
    const offline = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await listDictationModels({ key: () => 'k', fetchImpl: offline })).toBeNull()
  })
})

describe('VoiceService.dictationModels', () => {
  let settings: Settings
  const store = { get: () => settings, save: (patch: Partial<Settings>) => Object.assign(settings, patch) }
  beforeEach(() => {
    settings = { ...DEFAULT_SETTINGS }
  })

  function service(key: string | null, fetchImpl: typeof fetch): VoiceService {
    const secrets = new Map<string, string>()
    if (key !== null) secrets.set('geminiKey', key)
    return new VoiceService({
      secrets: { get: (name: string) => secrets.get(name) ?? null, set: (name: string, value: string) => secrets.set(name, value), delete: (name: string) => secrets.delete(name) },
      settings: store,
      fetchImpl,
    } as unknown as ConstructorParameters<typeof VoiceService>[0])
  }

  it('lists what the key can use, keeps known prices, guesses none, and asks Google once a session', async () => {
    const { fetchImpl, calls } = listFetch()
    const voice = service('k', fetchImpl)
    const first = await voice.dictationModels()
    expect(first.live).toBe(true)
    expect(first.models[0]).toEqual({ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' })
    expect(first.models.find((model) => model.id === 'gemini-3.5-transcribe')?.centsPerMinute).toBe(0.54)
    expect(first.models.find((model) => model.id === 'gemini-3.1-flash-lite')?.centsPerMinute).toBe(0.11)
    expect(first.models.find((model) => model.id === 'gemini-3.8-flash')?.centsPerMinute).toBeUndefined()
    await voice.dictationModels()
    expect(calls).toHaveLength(1)
  })

  it('falls back to the fixed list with no key, or when Google cannot be asked', async () => {
    const none = await service(null, listFetch().fetchImpl).dictationModels()
    expect(none).toEqual({ models: DICTATION_MODELS, live: false })
    const refused = await service('k', listFetch(500, {}).fetchImpl).dictationModels()
    expect(refused.live).toBe(false)
    expect(refused.models.map((model) => model.id)).toEqual(DICTATION_MODELS.map((model) => model.id))
  })
})

describe('saving the chosen dictation model', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-dictation-models-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('accepts a model Google lists that the fixed list does not know, and it survives a restart', () => {
    const file = join(dir, 'settings.json')
    const store = new SettingsStore(file, { hostname: () => 'test' })
    expect(store.save({ dictationModel: 'gemini-4-hydrogen' }).dictationModel).toBe('gemini-4-hydrogen')
    expect(new SettingsStore(file, { hostname: () => 'test' }).get().dictationModel).toBe('gemini-4-hydrogen')
    expect(store.save({ dictationModel: 'gemini-3.5-transcribe' }).dictationModel).toBe('gemini-3.5-transcribe')
  })

  it('still refuses anything that is not a Gemini model id', () => {
    const store = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test' })
    for (const bad of ['', 'gpt-5', 'gemini-4 hydrogen', 'gemini-../../x', 'GEMINI-4-HYDROGEN', 'models/gemini-4-hydrogen']) {
      expect(store.save({ dictationModel: bad }).dictationModel, bad).toBe(DEFAULT_SETTINGS.dictationModel)
    }
    expect(isDictationModelId('gemini-4-hydrogen')).toBe(true)
    expect(isDictationModelId('claude-opus')).toBe(false)
  })
})

describe('a chosen model Google does not serve', () => {
  const CHOICE: ModelChoice = { ...DEFAULT_CHOICE, transcribe: SPEECH_MODEL }
  const PCM = Buffer.alloc(16_000 * 2)

  function fakeFetch(answer: (url: string) => { status: number; body: unknown }) {
    const sent: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      sent.push(url)
      const { status, body } = answer(url)
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body } as unknown as Response
    }) as unknown as typeof fetch
    return { fetchImpl, sent }
  }

  it('uses the chosen listed model when it answers', async () => {
    const { fetchImpl, sent } = fakeFetch((url) =>
      url.includes('gemini-4-hydrogen:generateContent') ? { status: 200, body: { candidates: [{ content: { parts: [{ text: 'Book the meeting.' }] } }] } } : { status: 500, body: {} },
    )
    expect(await transcribe({ key: () => 'k', fetchImpl }, PCM, CHOICE, { model: 'gemini-4-hydrogen' })).toBe('Book the meeting.')
    expect(sent).toHaveLength(1)
  })

  it('a 404 hands the audio to gemini-3.5-transcribe instead of failing', async () => {
    const { fetchImpl, sent } = fakeFetch((url) => {
      if (url.includes('gemini-4-gone:generateContent')) return { status: 404, body: { error: { message: 'models/gemini-4-gone is not found' } } }
      if (url.endsWith('/v1beta/interactions')) return { status: 200, body: { output_text: 'Book the meeting.' } }
      return { status: 500, body: {} }
    })
    expect(await transcribe({ key: () => 'k', fetchImpl }, PCM, CHOICE, { model: 'gemini-4-gone' })).toBe('Book the meeting.')
    expect(sent[0]).toContain('gemini-4-gone:generateContent')
    expect(sent[1]).toMatch(/\/v1beta\/interactions$/)
    expect(sent).toHaveLength(2)
  })
})
