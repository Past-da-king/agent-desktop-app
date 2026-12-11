/**
 * The device link's frame reader (11 Dec 2026): it must give back exactly the frames that were written, however the
 * bytes arrive, and it must not do it by copying the whole message again on every read. One 20 MB voice note in 16 KB
 * chunks cost 3618 ms of blocking copies the old way; the link's own pings starved and the phone gave up on a live
 * connection. Correctness first, then a bound on the cost.
 */
import { describe, expect, it } from 'vitest'

import { FrameReader, OP, encodeFrame } from '../src/main/devices/ws'

function shape(frames: Array<{ fin: boolean; opcode: number; payload: Buffer; rsv1: boolean }>): string[] {
  return frames.map((f) => `${f.fin ? 'F' : '-'}${f.opcode}:${f.payload.length}:${f.rsv1 ? 'z' : '-'}`)
}

/** A stream of assorted frames (masked and not, empty, 126 and 127 lengths, compressed flag). */
function stream(): Buffer {
  const sizes = [0, 1, 2, 125, 126, 127, 128, 255, 256, 1000, 70_000]
  const parts: Buffer[] = []
  for (let i = 0; i < sizes.length; i += 1) {
    const opcode = [OP.text, OP.binary, OP.ping, OP.pong][i % 4] as number
    parts.push(encodeFrame(opcode, Buffer.alloc(sizes[i] as number, i + 1), i % 2 === 0, true, i % 5 === 0))
  }
  return Buffer.concat(parts)
}

describe('the frame reader', () => {
  it('reads the same frames whatever size the bytes arrive in', () => {
    const bytes = stream()
    const whole = new FrameReader()
    const expected = shape(whole.push(bytes))
    expect(expected).toHaveLength(11)
    for (const chunk of [1, 2, 3, 7, 100, 4096, bytes.length]) {
      const reader = new FrameReader()
      const frames = []
      for (let i = 0; i < bytes.length; i += chunk) frames.push(...reader.push(bytes.subarray(i, i + chunk)))
      expect(shape(frames), `chunks of ${chunk}`).toEqual(expected)
    }
  })

  it('gives the payload bytes back exactly, masked or not', () => {
    const payload = Buffer.from('a voice note is not a frame', 'utf8')
    for (const masked of [true, false]) {
      const reader = new FrameReader()
      const frames = reader.push(encodeFrame(OP.text, payload, masked, true, false))
      expect(frames).toHaveLength(1)
      expect(frames[0]?.payload.toString('utf8')).toBe(payload.toString('utf8'))
      expect(frames[0]?.masked).toBe(masked)
    }
  })

  it('a message bigger than the limit is refused, not buffered for ever', () => {
    const reader = new FrameReader(1024)
    expect(() => reader.push(encodeFrame(OP.text, Buffer.alloc(4096, 1), true, true, false))).toThrow(/too large/)
  })

  it('one 20 MB message in 16 KB chunks is read in tens of milliseconds, not seconds', () => {
    const reader = new FrameReader()
    const frame = encodeFrame(OP.text, Buffer.alloc(20 * 1024 * 1024, 7), true, true, false)
    const started = Date.now()
    let frames = 0
    for (let i = 0; i < frame.length; i += 16 * 1024) frames += reader.push(frame.subarray(i, i + 16 * 1024)).length
    const ms = Date.now() - started
    expect(frames).toBe(1)
    // The old reader took 3618 ms on this; a generous bound still catches a return to copying per chunk.
    expect(ms).toBeLessThan(1_500)
  })
})
