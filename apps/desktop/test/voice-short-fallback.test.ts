import { describe, expect, it } from 'vitest'

import { routeTranscription } from '../src/main/voice/groq'

const PCM = Buffer.alloc(16_000 * 2 * 45) // a 45 s note
const PIECE = 'this is a full sentence of the note that goes on for quite a few words so that nothing is lost today'

function groqSequence(bodies: Array<{ text: string; lp: number }>) {
  let n = 0
  const fetchImpl = (async () => {
    const b = bodies[Math.min(n++, bodies.length - 1)]!
    return { ok: true, status: 200, json: async () => ({ text: b.text, language: 'english', segments: [{ avg_logprob: b.lp, compression_ratio: 1.1, no_speech_prob: 0.01, text: b.text }] }) } as unknown as Response
  }) as typeof fetch
  return { fetchImpl, calls: () => n }
}

describe('a fallback that is far too short for the audio never replaces the whole note', () => {
  it('writes the 45 s note down again in pieces when Gemini returns one word', async () => {
    const groq = groqSequence([{ text: 'garbled few words', lp: -1.7 }, { text: PIECE, lp: -0.2 }])
    const out = await routeTranscription(
      { provider: 'groq', key: () => 'gsk_test', fetchImpl: groq.fetchImpl, gemini: async () => 'Museum' },
      PCM,
    )
    expect(out.text).toBe(`${PIECE} ${PIECE}`)
    expect(groq.calls()).toBe(3) // the first pass, then two 30 s / 15 s pieces
  })
  it('keeps a fallback that is long enough as it is', async () => {
    const groq = groqSequence([{ text: 'garbled few words', lp: -1.7 }])
    const out = await routeTranscription(
      { provider: 'groq', key: () => 'gsk_test', fetchImpl: groq.fetchImpl, gemini: async () => PIECE },
      PCM,
    )
    expect(out).toEqual({ text: PIECE, path: 'gemini-garbled' })
    expect(groq.calls()).toBe(1)
  })
})

it('recovers the whole note through Groq chunks when Gemini is rate limited', async () => {
  const groq = groqSequence([{ text: 'a word', lp: -1.7 }, { text: PIECE, lp: -0.2 }])
  await expect(routeTranscription({
    provider: 'groq', key: () => 'gsk_test', fetchImpl: groq.fetchImpl,
    gemini: async () => { throw new Error('HTTP 429') },
  }, PCM)).resolves.toEqual({ text: `${PIECE} ${PIECE}`, path: 'groq-garbled-fallback' })
  expect(groq.calls()).toBe(3)
})

it('returns the failure without sending audio to Groq when the chosen Gemini API is rate limited', async () => {
  const groq = groqSequence([{ text: PIECE, lp: -0.2 }])
  await expect(routeTranscription({
    provider: 'gemini', key: () => 'gsk_test', fetchImpl: groq.fetchImpl,
    gemini: async () => { throw new Error('HTTP 429') },
  }, PCM)).rejects.toThrow('HTTP 429')
  expect(groq.calls()).toBe(0)
})
