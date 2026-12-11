/**
 * Live voice notes (9 Dec 2026): the note is spoken by a Gemini Live model and streamed to his phone while it is being
 * spoken, so he hears it in about a second instead of waiting for the whole file.
 *
 * Measured on his key the same night, one 58-word note: gemini-3.8-flash-tts gave nothing for 7.4 s and then the whole
 * file; gemini-3.8-live gave its first audio at 0.9 s and said all 58 words; gemini-4-live started at 0.8 s but left 9
 * of 58 words out. Live speaks at about normal speed, so the WHOLE note takes as long as it lasts: it only wins because
 * every piece is passed on as it comes ([LiveNoteOptions.onAudio]). The finished audio is still saved as the chat's note.
 *
 * Live is a conversation model, not a reader, so it is told to read word for word and its own transcript of what it
 * said is checked against the script afterwards ([coverage]); a note that left too much out is made again by the
 * speech model for the saved copy.
 */
import type { SocketFactory } from './live'

/** Live models that read a script word for word, best first. Gemini 4 Live drops words, so it is not here. */
export const LIVE_NOTE_MODELS = ['gemini-3.8-live', 'gemini-3.1-flash-live-preview']

/** Below this share of the script's words in what Live said, the saved note is made again by the speech model. */
export const MIN_COVERAGE = 0.85

/** No audio this long after the socket opened: give up, so the speech model can make the note instead. */
export const FIRST_AUDIO_MS = 8_000

export interface LiveNoteOptions {
  url: string
  key: string
  model: string
  voice: string
  script: string
  style: string
  socket: SocketFactory
  /** Each piece of 24 kHz mono 16-bit PCM, as it arrives. */
  onAudio: (pcm: Buffer) => void
  /** Called once, at the first piece of audio. */
  onFirstAudio?: () => void
  firstAudioMs?: number
  /** Ends the note early (the run was stopped). */
  signal?: AbortSignal
}

export interface LiveNoteResult {
  pcm: Buffer
  /** What Live says it said (its own transcript). */
  said: string
}

/** The instruction: a voice, never a speaker of its own. */
export function readerPrompt(style: string): string {
  const how = style.trim() === '' ? 'warm and relaxed' : style.trim().slice(0, 300)
  return [
    'You are only a voice. The user message is a voice note script.',
    'Read it aloud exactly as written, word for word, from the first word to the last.',
    'Do not add anything: no greeting, no reply, no comment, no question. Do not leave anything out. Do not change any word.',
    `Say it like this: ${how}.`,
  ].join(' ')
}

/** The script as Live reads it: no vocal tags (a speech model performs <laugh>; Live would read it out). */
export function liveScript(script: string): string {
  return script.replace(/<[a-z][a-z ]{1,24}>/gi, ' ').replace(/[ \t]{2,}/g, ' ').trim()
}

const words = (text: string): string[] =>
  text.toLowerCase().replace(/[’']/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter((w) => w !== '')

/** Share of the script's words that are in what was said, 0..1. */
export function coverage(script: string, said: string): number {
  const want = words(liveScript(script))
  if (want.length === 0) return 1
  const got = new Map<string, number>()
  for (const w of words(said)) got.set(w, (got.get(w) ?? 0) + 1)
  let hit = 0
  for (const w of want) {
    const n = got.get(w) ?? 0
    if (n > 0) { hit += 1; got.set(w, n - 1) }
  }
  return hit / want.length
}

/** How long the whole note may take: as long as it lasts (about 11 characters a second) and a margin. */
export function noteBudgetMs(script: string): number {
  return Math.round((script.length / 11) * 1000 * 1.6) + 20_000
}

/** Speaks the script through a Live model, passing on every piece of audio as it comes. */
export function liveNote(options: LiveNoteOptions): Promise<LiveNoteResult> {
  return new Promise<LiveNoteResult>((resolve, reject) => {
    const pieces: Buffer[] = []
    let said = ''
    let settled = false
    let gotAudio = false
    const ws = options.socket(`${options.url}?key=${encodeURIComponent(options.key)}`)
    const finish = (error: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(firstTimer)
      clearTimeout(wholeTimer)
      options.signal?.removeEventListener('abort', onAbort)
      try { ws.close(1000) } catch { /* already closed */ }
      if (error !== null) reject(error)
      else resolve({ pcm: Buffer.concat(pieces), said: said.trim() })
    }
    const onAbort = (): void => finish(new Error('The voice note was stopped.'))
    options.signal?.addEventListener('abort', onAbort)
    const firstTimer = setTimeout(() => { if (!gotAudio) finish(new Error('Live gave no audio in time.')) }, options.firstAudioMs ?? FIRST_AUDIO_MS)
    const wholeTimer = setTimeout(() => finish(new Error('Live did not finish the note in time.')), noteBudgetMs(options.script))
    ws.onopen = () => {
      ws.send(JSON.stringify({
        setup: {
          model: `models/${options.model}`,
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } } },
          systemInstruction: { parts: [{ text: readerPrompt(options.style) }] },
          outputAudioTranscription: {},
        },
      }))
    }
    ws.onmessage = (event) => {
      void (async () => {
        const raw = typeof event.data === 'string' ? event.data
          : event.data instanceof ArrayBuffer ? Buffer.from(event.data).toString('utf8')
          : typeof (event.data as Blob | undefined)?.text === 'function' ? await (event.data as Blob).text()
          : Buffer.isBuffer(event.data) ? event.data.toString('utf8') : ''
        let message: Record<string, unknown>
        try { message = JSON.parse(raw) as Record<string, unknown> } catch { return }
        if (message['setupComplete'] !== undefined) {
          ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: liveScript(options.script) }] }], turnComplete: true } }))
          return
        }
        const content = message['serverContent'] as {
          modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> }
          outputTranscription?: { text?: string }
          turnComplete?: boolean
        } | undefined
        if (content === undefined) return
        for (const part of content.modelTurn?.parts ?? []) {
          const data = part.inlineData?.data
          if (typeof data !== 'string' || data === '' || settled) continue
          const pcm = Buffer.from(data, 'base64')
          pieces.push(pcm)
          if (!gotAudio) { gotAudio = true; options.onFirstAudio?.() }
          options.onAudio(pcm)
        }
        if (typeof content.outputTranscription?.text === 'string') said += content.outputTranscription.text
        if (content.turnComplete === true) finish(gotAudio ? null : new Error('Live said nothing.'))
      })()
    }
    ws.onerror = () => finish(new Error('The Live connection failed.'))
    // After turnComplete this is a no-op; before it, the note is incomplete.
    ws.onclose = (event) => finish(new Error(`The Live connection closed (${event.code}${event.reason ? `: ${String(event.reason).slice(0, 120)}` : ''}).`))
  })
}
