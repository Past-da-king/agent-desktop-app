import { describe, expect, it } from 'vitest'
import { playLive, toFloats } from '../src/renderer/voice/live-play'

/** 9 Dec 2026, "same with the PC": a live voice note plays on the PC as it is spoken, piece after piece. */
class FakeContext {
  currentTime = 0
  started: Array<{ at: number; samples: number }> = []
  closed = false
  destination = {}
  createBuffer(_channels: number, length: number, rate: number) {
    const data = new Float32Array(length)
    return { duration: length / rate, getChannelData: () => data, length }
  }
  createBufferSource() {
    const self = this
    return {
      buffer: null as { length: number } | null,
      connect() {},
      start(at: number) { self.started.push({ at, samples: this.buffer?.length ?? 0 }) },
    }
  }
  suspended = false
  async close() { this.closed = true }
  async suspend() { this.suspended = true }
  async resume() { this.suspended = false }
}

describe('playing a live note as it comes', () => {
  it('lines each new piece up right after the last and stops once it is done', async () => {
    const spoken = new Uint8Array(24_000 * 2 * 3) // three seconds said, in three pieces
    let calls = 0
    const ctx = new FakeContext()
    const run = playLive('n.wav', async (_file, from) => {
      calls += 1
      const end = Math.min(spoken.length, from + 48_000)
      return { data: spoken.subarray(from, end), done: end >= spoken.length, rate: 24_000 }
    }, () => { const c = ctx as unknown as AudioContext; setInterval(() => { ctx.currentTime += 0.02 }, 20).unref?.(); return c })
    expect(await run.finished).toBe(true)
    expect(ctx.started.map((s) => s.samples)).toEqual([24_000, 24_000, 24_000])
    // Back to back: each starts where the one before ends.
    expect(ctx.started[1]!.at).toBeCloseTo(ctx.started[0]!.at + 1, 5)
    expect(ctx.closed).toBe(true)
    expect(calls).toBeGreaterThanOrEqual(4)
  }, 20_000)

  it('nothing being spoken: says so, so the saved note plays instead', async () => {
    const run = playLive('n.wav', async () => null, () => new FakeContext() as unknown as AudioContext)
    expect(await run.finished).toBe(false)
  })

  it('pauses where it is and carries on', async () => {
    const ctx = new FakeContext()
    let given = false
    const run = playLive('n.wav', async () => {
      if (given) return { data: new Uint8Array(0), done: true, rate: 24_000 }
      given = true
      return { data: new Uint8Array(4_800), done: false, rate: 24_000 }
    }, () => ctx as unknown as AudioContext)
    await new Promise((r) => setTimeout(r, 50))
    run.pause()
    expect(ctx.suspended).toBe(true)
    run.resume()
    expect(ctx.suspended).toBe(false)
    run.stop()
    expect(await run.finished).toBe(true)
  })

  it('reads little-endian 16-bit samples', () => {
    expect(Array.from(toFloats(new Uint8Array([0x00, 0x40, 0x00, 0xc0])))).toEqual([0.5, -0.5])
  })
})
