/**
 * A long voice note in pieces (11 Dec 2026). A phone sends its take in 256 KB pieces from the offset the computer has,
 * so a dropped link costs one piece and not an eight-minute recording; every step is idempotent by recording id, and
 * the pass only runs once the byte count the device promised is really there.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { PendingTakes, passLimitMs } from '../src/main/dictation/pending'

const dirs: string[] = []
afterEach(async () => {
  // A pass that is still saving must finish before its folder goes, or the test reports a spurious ENOENT.
  await new Promise((resolve) => setTimeout(resolve, 100))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Wait until the take is written down (the pass runs in the background). */
async function until(queue: PendingTakes, id: string, state: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await queue.details(id))?.state === state) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function make(opts: { text?: string; fail?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'take-pieces-'))
  dirs.push(dir)
  const passes: Array<{ bytes: number; names: string[] }> = []
  const replaced: string[] = []
  const queue = new PendingTakes({
    dir,
    batch: async (pcm, _signal, extra) => {
      passes.push({ bytes: pcm.length, names: extra.names })
      return opts.fail === true ? { ok: false as const, error: 'quota' } : { ok: true as const, text: opts.text ?? 'the clean words' }
    },
    replace: (_take, text) => void replaced.push(text),
    log: () => undefined,
  })
  return { dir, queue, passes, replaced }
}

/** A take of `pieces` pieces of 256 KB. */
const take = (pieces: number): Buffer => Buffer.alloc(pieces * 256 * 1024, 9)

async function upload(queue: PendingTakes, id: string, audio: Buffer, size = 256 * 1024): Promise<number[]> {
  await queue.expect({ id, chat: 'main', live: 'the live caption', bytes: audio.length })
  const offsets: number[] = []
  for (let offset = 0; offset < audio.length; offset += size) {
    const piece = audio.subarray(offset, Math.min(audio.length, offset + size))
    const answer = await queue.append(id, offset, piece)
    offsets.push(answer.received)
  }
  return offsets
}

describe('a take that arrives in pieces', () => {
  it('joins the pieces on disk byte for byte and runs the pass once', async () => {
    const { dir, queue, passes, replaced } = make({ text: 'The tender pack is nearly done.' })
    const audio = take(4)
    const offsets = await upload(queue, 'take-a', audio)
    expect(offsets).toEqual([262144, 524288, 786432, 1048576])
    const ended = await queue.finish('take-a')
    expect(ended.complete).toBe(true)
    expect(ended.received).toBe(audio.length)
    expect(readFileSync(join(dir, 'take-a.pcm'))).toEqual(audio)
    await new Promise((r) => setTimeout(r, 50))
    expect(passes).toHaveLength(1)
    expect(passes[0]?.bytes).toBe(audio.length)
    expect(replaced).toEqual(['The tender pack is nearly done.'])
  })

  it('takes the phone names and languages with the start', async () => {
    const { queue, passes } = make()
    await queue.expect({ id: 'take-b', chat: 'main', live: 'cap', names: ['Mthashana', 'LondaCorp'], languages: ['zu-ZA'] })
    await queue.append('take-b', 0, Buffer.alloc(1024, 1))
    await queue.finish('take-b')
    await new Promise((r) => setTimeout(r, 30))
    expect(passes[0]?.names).toEqual(['Mthashana', 'LondaCorp'])
  })

  it('a piece sent twice is acknowledged, never written twice', async () => {
    const { dir, queue } = make()
    const audio = take(2)
    await queue.expect({ id: 'take-c', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-c', 0, audio.subarray(0, 262144))
    const again = await queue.append('take-c', 0, audio.subarray(0, 262144))
    expect(again).toEqual({ received: 262144, duplicate: true })
    const tail = await queue.append('take-c', 262144, audio.subarray(262144))
    expect(tail.received).toBe(audio.length)
    expect(readFileSync(join(dir, 'take-c.pcm'))).toEqual(audio)
  })

  it('a piece that overlaps what is here fills the gap instead of doubling the audio', async () => {
    const { dir, queue } = make()
    const audio = take(2)
    await queue.expect({ id: 'take-d', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-d', 0, audio.subarray(0, 200_000))
    // The phone re-sends from a point it already passed (its own idea of the offset was behind).
    const answer = await queue.append('take-d', 150_000, audio.subarray(150_000, 400_000))
    expect(answer.received).toBe(400_000)
    expect(readFileSync(join(dir, 'take-d.pcm'))).toEqual(audio.subarray(0, 400_000))
  })

  it('a piece from the future says where to carry on from', async () => {
    const { queue } = make()
    await queue.expect({ id: 'take-e', chat: 'main', live: 'cap', bytes: 1_000_000 })
    await queue.append('take-e', 0, Buffer.alloc(300_000, 1))
    await expect(queue.append('take-e', 900_000, Buffer.alloc(100_000, 1))).rejects.toThrow(/has 300000 bytes/)
  })

  it('carries on where it left off after a dropped link', async () => {
    const { dir, queue, passes } = make()
    const audio = take(4)
    await queue.expect({ id: 'take-f', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-f', 0, audio.subarray(0, 262144))
    await queue.append('take-f', 262144, audio.subarray(262144, 524288))
    // The link went. The device comes back and asks: the answer is its resume point, and the take is still open.
    const state = await queue.details('take-f')
    expect(state).toMatchObject({ state: 'uploading', received: 524288, bytes: audio.length })
    const reopened = await queue.expect({ id: 'take-f', chat: 'main', live: 'cap', bytes: audio.length })
    expect(reopened.received).toBe(524288)
    expect(reopened.state).toBe('uploading')
    await queue.append('take-f', 524288, audio.subarray(524288, 786432))
    await queue.append('take-f', 786432, audio.subarray(786432))
    const ended = await queue.finish('take-f')
    expect(ended.complete).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(readFileSync(join(dir, 'take-f.pcm'))).toEqual(audio)
    expect(passes).toHaveLength(1)
  })

  it('does not run a take that is not all here, and says how much it has', async () => {
    const { queue, passes } = make()
    const audio = take(2)
    await queue.expect({ id: 'take-g', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-g', 0, audio.subarray(0, 262144))
    const ended = await queue.finish('take-g')
    expect(ended.complete).toBe(false)
    expect(ended.received).toBe(262144)
    expect(ended.expected).toBe(audio.length)
    await new Promise((r) => setTimeout(r, 30))
    expect(passes).toHaveLength(0)
  })

  it('the end said twice runs the pass once', async () => {
    const { queue, passes } = make()
    const audio = take(1)
    await queue.expect({ id: 'take-h', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-h', 0, audio)
    expect((await queue.finish('take-h')).complete).toBe(true)
    await until(queue, 'take-h', 'done')
    expect((await queue.finish('take-h')).state).toBe('done')
    await new Promise((r) => setTimeout(r, 30))
    expect(passes).toHaveLength(1)
  })

  it('a take that already failed is opened again by its own start, as a resend always did', async () => {
    const { queue } = make({ fail: true })
    const audio = take(1)
    await queue.expect({ id: 'take-i', chat: 'main', live: 'cap', bytes: audio.length })
    await queue.append('take-i', 0, audio)
    await queue.finish('take-i')
    await new Promise((r) => setTimeout(r, 30))
    expect((await queue.details('take-i'))?.state).toBe('failed')
    const again = await queue.expect({ id: 'take-i', chat: 'main', live: 'cap', bytes: audio.length })
    expect(again.state).toBe('uploading')
    // The audio it already had is still there: nothing to send again.
    expect(again.received).toBe(audio.length)
  })

  it('a take written down is left alone', async () => {
    const { queue, passes } = make({ text: 'done already' })
    const audio = take(1)
    await upload(queue, 'take-j', audio)
    await queue.finish('take-j')
    await new Promise((r) => setTimeout(r, 30))
    const again = await queue.expect({ id: 'take-j', chat: 'main', live: 'cap', bytes: audio.length })
    expect(again).toMatchObject({ state: 'done', duplicate: true })
    await queue.append('take-j', 0, audio)
    expect((await queue.finish('take-j')).state).toBe('done')
    expect(passes).toHaveLength(1)
  })
})

describe('the pass gets its own time', () => {
  it('an eight minute take is not cut off at 100 s', () => {
    const eightMinutes = 510 * 32_000
    expect(passLimitMs(eightMinutes)).toBe(570_000)
    expect(passLimitMs(10 * 32_000)).toBe(120_000)
    expect(passLimitMs(60 * 60 * 32_000)).toBe(900_000)
  })
})
