/**
 * 23 Dec 2026: chat_read read every chat row but the helpers' (138,000 rows, 830 MB of heap a call) on the server
 * node's main thread; six at once ran it out of memory. It reads the chat and the range asked for, and no more.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { ChatItem } from '@agent/core'

import { Store } from '../src/main/db'
import { chatSegments, spokenRows } from '../src/main/memory/chats'
import { chatTools } from '../src/main/tools/chats'
import { testContext, toolNamed } from './support'

const dirs: string[] = []
const stores: Store[] = []

function fileStore(): { store: Store; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'chatread-'))
  dirs.push(dir)
  const file = join(dir, 'agent.db')
  const store = new Store(file)
  stores.push(store)
  return { store, file }
}

afterAll(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function read(store: Store, input: Record<string, unknown>): Promise<string> {
  const tool = toolNamed(chatTools({ store, search: async () => [] }), 'chat_read')
  const out = await tool.run(input, testContext())
  return typeof out === 'string' ? out : JSON.stringify(out)
}

/** The numbered messages of an answer: "[n] Who (when): text". */
const lines = (out: string): Array<[number, string]> => [...out.matchAll(/^\[(\d+)\] [^\n]*?\): (.*)$/gm)].map((m) => [Number(m[1]), m[2]!])

describe('chat_read ranges', () => {
  it('numbers the same messages as the whole-table way, in every chat and stretch', async () => {
    const { store } = fileStore()
    let at = 1_000
    const add = async (kind: string, text: string, meta: Record<string, unknown> = {}): Promise<void> => {
      await store.upsert('chat_item', { id: `r${at}`, kind: kind as ChatItem['kind'], text, meta: JSON.stringify(meta), createdAt: at++ })
    }
    await add('activity', 'a step before anything was said')
    for (let i = 0; i < 300; i++) {
      const meta = i % 3 === 0 ? { chat: 'cother1234' } : {}
      if (i === 100 || i === 200) await add('notice', 'New chat', { ...meta, divider: true })
      await add(i % 2 === 0 ? 'user' : 'agent', `message ${i}`, meta)
      await add('activity', 'step', meta)
      await add('activity', 'helper step', { ...meta, helper: 'h1' })
      if (i % 50 === 0) await add('agent', ' \n\t\u00a0 ', meta)
      if (i % 60 === 0) await add('helper', 'card', meta)
    }
    const segments = chatSegments(await store.list('chat_item'))
    expect(segments.length).toBeGreaterThan(2)
    for (const segment of segments) {
      const expected = spokenRows(segment).map((row) => row.text)
      for (const [from, to] of [[1, 40], [17, 33], [Math.max(1, expected.length - 5), expected.length + 50]]) {
        const out = await read(store, { chat_id: segment.id, from, to })
        expect(out).toContain(`, ${expected.length} messages`)
        const want = expected.slice(from! - 1, to).slice(0, 120).map((text, i): [number, string] => [from! + i, text])
        expect(lines(out)).toEqual(want)
      }
      expect(await read(store, { chat_id: segment.id, from: expected.length + 1 })).toContain(`It has only ${expected.length} messages.`)
    }
    expect(await read(store, { chat_id: 'nope' })).toBe('No chat with id nope.')
  }, 60_000)
})

describe('a long chat in a big table', () => {
  const TOTAL = 600_000
  let store: Store
  let spoken = 0

  beforeAll(() => {
    const made = fileStore()
    store = made.store
    const db = new DatabaseSync(made.file)
    const insert = db.prepare("INSERT INTO rows(entity, cid, stamp, deleted, payload) VALUES('chat_item', ?, ?, 0, ?)")
    const body = 'x'.repeat(600)
    db.exec('BEGIN')
    for (let i = 0; i < TOTAL; i++) {
      // As on the server: mostly helpers' steps, then the main chat's own steps, then what was said.
      const kind = i % 12 === 0 ? (i % 24 === 0 ? 'user' : 'agent') : 'activity'
      if (kind !== 'activity') spoken++
      const meta = kind === 'activity' ? JSON.stringify(i % 4 === 1 ? {} : { helper: 'h1', run: { stdout: body } }) : '{}'
      insert.run(`r${i}`, String(i).padStart(9, '0'), JSON.stringify({ kind, text: `message ${i} ${body}`, meta, createdAt: 1_000 + i }))
    }
    db.exec('COMMIT')
    db.close()
    store.startReader()
  }, 300_000)

  it('six reads at once stay quick, small and off the main thread', async () => {
    const before = process.memoryUsage().heapUsed
    let peak = before
    let last = performance.now()
    let longest = 0
    const beat = setInterval(() => {
      const now = performance.now()
      longest = Math.max(longest, now - last)
      last = now
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    }, 10)
    const started = performance.now()
    const froms = [spoken - 39, spoken - 79, spoken - 119, spoken - 159, 20_001, 1]
    const answers = await Promise.all(froms.map(async (from) => {
      const out = await read(store, { chat_id: 'r0', from, to: from + 39 })
      peak = Math.max(peak, process.memoryUsage().heapUsed)
      return out
    }))
    const ms = performance.now() - started
    longest = Math.max(longest, performance.now() - last)
    clearInterval(beat)
    console.log(JSON.stringify({ rows: TOTAL, spoken, sixReadsMs: Math.round(ms), longestMainThreadGapMs: Math.round(longest), peakHeapGrowthMB: Math.round((peak - before) / 1048576) }))
    answers.forEach((out, i) => {
      expect(out).toContain(`, ${spoken} messages`)
      expect(lines(out).map(([n]) => n)).toEqual(Array.from({ length: 40 }, (_, k) => froms[i]! + k))
    })
    expect(ms).toBeLessThan(15_000)
    expect(longest).toBeLessThan(1_000)
    expect((peak - before) / 1048576).toBeLessThan(200)
  }, 300_000)
})
