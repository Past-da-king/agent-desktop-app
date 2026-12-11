/**
 * Plays a live voice note while it is still being spoken (9 Dec 2026, "same with the PC"): asks for the audio said so
 * far (voice.noteLive, 24 kHz mono PCM16 from a byte offset) every quarter second and lines each piece up right after
 * the last one, so it sounds as one note. Ends when the note is done and everything has played, or on stop().
 */
export type LiveFetch = (file: string, from: number) => Promise<{ data: Uint8Array; done: boolean; rate: number } | null>

export interface LivePlayback {
  /** True when it played (some or all); false when nothing was being spoken: play the saved note instead. */
  finished: Promise<boolean>
  stop(): void
  /** Holds it where it is (9 Dec 2026); what is still being spoken keeps coming and waits. */
  pause(): void
  resume(): void
}

const POLL_MS = 250

/** Little-endian 16-bit samples to floats in -1..1. */
export function toFloats(bytes: Uint8Array): Float32Array {
  const samples = Math.floor(bytes.length / 2)
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2)
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i += 1) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

export function playLive(file: string, fetch: LiveFetch, makeContext: () => AudioContext = () => new AudioContext()): LivePlayback {
  let stopped = false
  let paused = false
  let ctx: AudioContext | null = null
  let wake: () => void = () => undefined
  const finished = (async (): Promise<boolean> => {
    let offset = 0
    let at = 0
    let any = false
    for (;;) {
      if (stopped) break
      const piece = await fetch(file, offset).catch(() => null)
      if (stopped) break
      if (piece === null) break
      const usable = piece.data.length - (piece.data.length % 2)
      if (usable > 0) {
        if (ctx === null) {
          ctx = makeContext()
          if (paused) void ctx.suspend().catch(() => undefined)
        }
        const floats = toFloats(piece.data.subarray(0, usable))
        const buffer = ctx.createBuffer(1, floats.length, piece.rate)
        buffer.getChannelData(0).set(floats)
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.connect(ctx.destination)
        const start = Math.max(at, ctx.currentTime + 0.05)
        source.start(start)
        at = start + buffer.duration
        offset += usable
        any = true
      }
      if (piece.done && usable === 0) break
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, POLL_MS) })
    }
    // Let what is lined up play out.
    while (!stopped && ctx !== null && ctx.currentTime < at) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 100) })
    void ctx?.close().catch(() => undefined)
    return any
  })()
  return {
    finished,
    pause: () => {
      paused = true
      void ctx?.suspend().catch(() => undefined)
    },
    resume: () => {
      paused = false
      void ctx?.resume().catch(() => undefined)
    },
    stop: () => {
      stopped = true
      void ctx?.close().catch(() => undefined)
      wake()
    },
  }
}
