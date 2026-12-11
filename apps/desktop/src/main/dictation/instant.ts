/**
 * Instant send's computer side, wired the same for the Electron app (main/index.ts) and the headless node
 * (headless/runtime.ts): the durable take queue (pending.ts), the runner's hold on the agent's turn, the voice.takeAudio
 * handler a paired phone calls, and the resume at start. No Electron here.
 */
import { join } from 'node:path'

import type { VoiceTakeAck, VoiceTakeInput, VoiceTakePiece, VoiceTakeStart } from '@agent/core'

import type { BatchResult } from './controller'
import { PendingTakes } from './pending'

/** The runner's half (runtime/runner.ts). */
export interface InstantRunner {
  setTakes(takes: PendingTakes): void
  refineDictated(take: string, text: string, clean: boolean, chat?: string | null): Promise<void>
  markRefining(take: string, chat?: string | null): Promise<void>
}

export interface InstantSendDeps {
  /** The data folder; takes are queued under `<dir>/voice-notes/pending-takes`. */
  dir: string
  /** The whole-audio pass (take-batch.ts, or the Electron dictation's own). */
  batch: (pcm: Buffer, signal: AbortSignal, extra?: { names?: string[]; languages?: string[] }) => Promise<BatchResult>
  runner: () => InstantRunner | null
  log: (message: string, fields?: Record<string, string | number | boolean>) => void
  /** Where the callers leave what to do with a take's text; one is made when none is given. */
  takeFinals?: Map<string, (text: string) => void>
  /** Keeps the take's whole audio as a recording (recordings/store.ts keepPhoneAudio), so it can be written down again. */
  keepAudio?: (pcm: Buffer) => Promise<string | null>
}

export interface InstantSend {
  queue: PendingTakes
  /** What to do with the whole-take text when it lands (the kept recording's transcript), by take id. */
  takeFinals: Map<string, (text: string) => void>
  /** The voice.takeAudio handler (one frame; every device that has not learned pieces yet). */
  takeAudio(input: VoiceTakeInput): Promise<VoiceTakeAck>
  /** The take in pieces: where to carry on from, the pieces, the end of it, and its state. */
  takeStart(input: VoiceTakeStart): Promise<VoiceTakeAck>
  takeChunk(input: VoiceTakePiece): Promise<VoiceTakeAck>
  takeEnd(input: { id: string; bytes?: number }): Promise<VoiceTakeAck>
  takeState(input: { id: string }): Promise<VoiceTakeAck>
  /** Runs every take the last run left queued or running. */
  resume(): Promise<number>
}

export function createInstantSend(deps: InstantSendDeps): InstantSend {
  const takeFinals = deps.takeFinals ?? new Map<string, (text: string) => void>()
  const queue = new PendingTakes({
    dir: join(deps.dir, 'voice-notes', 'pending-takes'),
    batch: (pcm, signal, extra) => deps.batch(pcm, signal, extra),
    replace: async (take, text) => {
      await deps.runner()?.refineDictated(take.id, text, true, take.chat)
      takeFinals.get(take.id)?.(text)
      takeFinals.delete(take.id)
    },
    retrying: (take) => deps.runner()?.markRefining(take.id, take.chat),
    retryFailed: (take) => deps.runner()?.refineDictated(take.id, '', false, take.chat),
    ...(deps.keepAudio === undefined ? {} : { keepAudio: (pcm) => deps.keepAudio?.(pcm) ?? Promise.resolve(null) }),
    log: deps.log,
  })
  deps.runner()?.setTakes(queue)
  return {
    queue,
    takeFinals,
    takeAudio: async (input) => {
      // The phone's half: its message is already in the chat; this is the audio for it, by recording id.
      if (input.audio === undefined) {
        if (input.retry !== true) return { ok: false, error: 'The take has no audio.' }
        const ok = await queue.retry(input.id)
        return { ok, state: ok ? 'queued' : ((await queue.state(input.id))?.state ?? 'unknown') }
      }
      const result = await queue.accept({
        id: input.id,
        chat: input.chat ?? null,
        live: input.caption ?? '',
        pcm: Buffer.from(input.audio),
        ...(input.names === undefined ? {} : { names: input.names }),
        ...(input.languages === undefined ? {} : { languages: input.languages }),
      })
      return { ok: true, state: result.state, duplicate: result.duplicate }
    },
    resume: () => queue.resume(),
    takeStart: async (input) => {
      // The device says what is coming and hears where to carry on from. It also fixes the row's own state, so a phone
      // that reconnects after a drop picks the take up again instead of starting it over.
      const opened = await queue.expect({
        id: input.id,
        chat: input.chat ?? null,
        live: input.caption ?? '',
        ...(input.bytes === undefined ? {} : { bytes: input.bytes }),
        ...(input.names === undefined ? {} : { names: input.names }),
        ...(input.languages === undefined ? {} : { languages: input.languages }),
      })
      return { ok: true, state: opened.state, duplicate: opened.duplicate, received: opened.received, ...(opened.bytes === undefined ? {} : { bytes: opened.bytes }) }
    },
    takeChunk: async (input) => {
      const piece = await queue.append(input.id, input.offset, Buffer.from(input.audio))
      if (input.last !== true) return { ok: true, state: 'uploading', received: piece.received, duplicate: piece.duplicate }
      const ended = await queue.finish(input.id)
      if (!ended.complete) return { ok: false, received: ended.received, ...(ended.expected === null ? {} : { bytes: ended.expected }), error: `The take is not all here: ${ended.received} of ${ended.expected ?? '?'} bytes.` }
      return { ok: true, state: ended.state, received: ended.received }
    },
    takeEnd: async (input) => {
      const ended = await queue.finish(input.id, input.bytes)
      if (!ended.complete) return { ok: false, state: ended.state, received: ended.received, ...(ended.expected === null ? {} : { bytes: ended.expected }), error: `The take is not all here: ${ended.received} of ${ended.expected ?? '?'} bytes.` }
      return { ok: true, state: ended.state, received: ended.received }
    },
    takeState: async (input) => {
      const at = await queue.details(input.id)
      if (at === null) return { ok: false, error: 'That take is not on this computer.' }
      return { ok: true, state: at.state, received: at.received, ...(at.bytes === undefined ? {} : { bytes: at.bytes }), ...(at.error === undefined ? {} : { error: at.error }) }
    },
  }
}

/** The piece handler a caller hands to registerVoiceIpc, so both the app and the node wire it the same way. */
export function takePiecesOf(send: InstantSend): { start: (i: VoiceTakeStart) => Promise<VoiceTakeAck>; chunk: (i: VoiceTakePiece) => Promise<VoiceTakeAck>; end: (i: { id: string; bytes?: number }) => Promise<VoiceTakeAck>; state: (i: { id: string }) => Promise<VoiceTakeAck> } {
  return { start: send.takeStart, chunk: send.takeChunk, end: send.takeEnd, state: send.takeState }
}
