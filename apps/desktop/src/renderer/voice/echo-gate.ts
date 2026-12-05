/**
 * The microphone gate: keeps the agent's own voice out of its ears.
 *
 * Why (5 Dec 2026): on a Live call out loud, what the speakers play goes back into the microphone. Gemini hears it as
 * the person speaking, cuts its own sentence with `interrupted`, answers itself, and his words come back as "you" turns
 * he never said. On his phone that was 16 of 19 "you" lines. Chromium's echo cancellation (audio.ts asks for it) is the
 * first belt, but it is a hardware and driver variable: on a phone, and on a laptop at volume, voice still leaks.
 *
 * So the microphone is judged chunk by chunk. Echo of our own voice rises and falls WITH the speaker, and is never
 * louder than it. A person talking over the top does not follow that envelope and is louder. Cheap, no FFT, and it runs
 * on the 100 ms chunk the capture already produces.
 *
 * He is never muted: nothing here is half duplex. A chunk dropped is one that is almost certainly our own voice; his
 * next word is judged on its own.
 */

/** Below this the microphone or the speaker counts as silent. */
export const ECHO_FLOOR = 0.02
/** How many 100 ms chunks the two envelopes are compared over (one second). */
export const ECHO_WINDOW = 8
/** How many of them must have had the speaker playing before there is anything to compare. */
export const ECHO_MIN_SAMPLES = 4
/** How alike the two envelopes must move, -1 to 1 (Pearson). Echo follows the speaker; speech does not. */
export const ECHO_ALIKE = 0.5
/** How many chunks late the echo may arrive: the room, the speaker and the microphone all add a little delay. */
export const ECHO_LAG = 2
/** The echo is never louder than what is playing: above this share of it, the sound is probably him. */
export const ECHO_SHARE = 0.9
/** As loud as the loudest thing the speaker recently played: he is talking over it, and that always goes. */
export const ECHO_BARGE_IN = 1
/** ...and at least this loud, so a quiet room and a quiet speaker is not mistaken for a person. */
export const ECHO_BARGE_FLOOR = 0.12

export type EchoVerdict = 'own' | 'mine'

interface Sample {
  mic: number
  played: number
}

/**
 * The level of one 16 kHz mono PCM16 chunk, on the same 0 to 1 scale as the speaker meter (pcm.ts `level`), so the two
 * can be compared without decoding to floats first.
 */
export function pcmLevel(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.byteLength / 2)
  if (samples === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let sum = 0
  for (let index = 0; index < samples; index += 1) {
    const value = view.getInt16(index * 2, true) / 32_768
    sum += value * value
  }
  return Math.min(1, Math.sqrt(sum / samples) * 3.2)
}

/** How much of what came back was our own voice. Counted so a call can say what it dropped. */
export class EchoGate {
  private readonly window: Sample[] = []
  private own = 0
  private ours = 0

  /** Chunks recognised as the agent's own voice through the speakers, and not sent. */
  get dropped(): number {
    return this.own
  }

  /** Chunks that went through, including silence. */
  get passed(): number {
    return this.ours
  }

  /** One chunk of microphone audio against the speaker's level at the same moment. */
  judge(pcm: Uint8Array, played: number): EchoVerdict {
    const mic = pcmLevel(pcm)
    this.remember({ mic, played: Number.isFinite(played) && played > 0 ? played : 0 })
    // Nothing of ours was in the air when this was said: it is him.
    if (this.window.every((sample) => sample.played <= ECHO_FLOOR)) return this.keep()
    // Silence under a playing speaker is neither: nothing to drop, and nothing to send.
    if (mic <= ECHO_FLOOR) return this.keep()
    const playing = this.window.filter((sample) => sample.played > ECHO_FLOOR)
    if (playing.length < ECHO_MIN_SAMPLES) return this.keep()
    // Talking over the top of it: as loud as the loudest the speakers have been this second, so it cannot be their
    // echo (an echo that arrives late is still quieter than the chunk that made it).
    const peak = Math.max(...playing.map((sample) => sample.played))
    if (mic >= peak * ECHO_BARGE_IN && mic >= ECHO_BARGE_FLOOR) return this.keep()
    const micMean = mean(playing.map((sample) => sample.mic))
    const playMean = mean(playing.map((sample) => sample.played))
    if (playMean <= 0) return this.keep()
    // Louder than what is playing, on average over the window: not an echo of it.
    if (micMean / playMean > ECHO_SHARE) return this.keep()
    // The one real signal: does what came back move the way the speaker moved? Echo does, a person does not. When the
    // speaker has no shape to match (a steady tone), nothing is judged and it goes through: his words are never dropped
    // on a guess.
    const alike = alikeAt(
      playing.map((sample) => sample.played),
      playing.map((sample) => sample.mic),
    )
    return alike !== null && alike >= ECHO_ALIKE ? this.drop() : this.keep()
  }

  reset(): void {
    this.window.length = 0
  }

  private remember(sample: Sample): void {
    this.window.push(sample)
    while (this.window.length > ECHO_WINDOW) this.window.shift()
  }

  private drop(): EchoVerdict {
    this.own += 1
    return 'own'
  }

  private keep(): EchoVerdict {
    this.ours += 1
    return 'mine'
  }
}

function mean(values: number[]): number {
  let sum = 0
  for (const value of values) sum += value
  return values.length === 0 ? 0 : sum / values.length
}

/** The best match between the two envelopes, allowing the echo to arrive a chunk or two late. */
function alikeAt(played: number[], mic: number[]): number | null {
  let best: number | null = null
  for (let lag = 0; lag <= ECHO_LAG; lag += 1) {
    const heard = correlation(played.slice(0, played.length - lag), mic.slice(lag))
    if (heard === null) continue
    if (best === null || heard > best) best = heard
  }
  return best
}

/** Pearson's r, or null when one of the two has no shape at all (every sample the same). */
function correlation(left: number[], right: number[]): number | null {
  if (left.length !== right.length || left.length === 0) return null
  const leftMean = mean(left)
  const rightMean = mean(right)
  let covariance = 0
  let leftSpread = 0
  let rightSpread = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = (left[index] ?? 0) - leftMean
    const b = (right[index] ?? 0) - rightMean
    covariance += a * b
    leftSpread += a * a
    rightSpread += b * b
  }
  // A steady tone, or a silent microphone, has no envelope to compare.
  if (leftSpread < 1e-9 || rightSpread < 1e-9) return null
  return covariance / Math.sqrt(leftSpread * rightSpread)
}
