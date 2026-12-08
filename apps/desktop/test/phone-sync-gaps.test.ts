/**
 * Phone sync without holes (8 Dec 2026): every data event carries the seq of its own change (the point a phone may
 * resume from), never the newest seq of the log when it is sent; a batch reaches a phone row by row instead of as a
 * reset; a catch-up pages instead of giving up after 3,000 entries; and a page of the main chat can be bounded on
 * both sides so the phone fills a hole after a reset.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { DataChange } from '@agent/core'

import { Store, resumePoints } from '../src/main/db'
import { SINCE_MAX_KEPT, changesForPhone, sinceOpts } from '../src/main/devices/phone-reads'
import { REPLY_WAKE_EVENT, REPLY_WAKE_MAX_AGE_MS, replyWakeOf, startReplyWake } from '../src/main/devices/reply-wake'
import { PHONE_BATCH_MAX, parsePrefs, phoneEvents } from '../src/shared/device-feed'

let dir = ''
let store: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-sync-gaps-'))
  store = new Store(join(dir, 'agent.db'))
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const V2 = parsePrefs({ v: 2 })

/** A phone as the contract says: apply each event in order, keep the newest seq applied, catch up from it. */
function phoneModel(): { seen: Set<string>; seq: number; apply(change: DataChange): void } {
  const model = {
    seen: new Set<string>(),
    seq: 0,
    apply(change: DataChange): void {
      const id = change.id ?? (change.row as { id?: string } | undefined)?.id
      if (id !== undefined) model.seen.add(id)
      if (typeof change.seq === 'number' && change.seq > model.seq) model.seq = change.seq
    },
  }
  return model
}

describe('resume points', () => {
  it('an event never carries a seq past a change still to come, whatever the grouping', () => {
    const events = [
      { change: { entity: 'chat_item', reset: true } as DataChange, seqs: [10, 12, 14] },
      { change: { entity: 'task' } as DataChange, seqs: [11] },
      { change: { entity: 'memory' } as DataChange, seqs: [13] },
    ]
    resumePoints(events)
    expect(events.map((e) => e.change.seq)).toEqual([10, 12, 14])
  })

  it('a rolled-back batch carries no seq at all', () => {
    const events = [{ change: { entity: 'task', seq: 5 } as DataChange, seqs: [5] }]
    resumePoints(events, false)
    expect(events[0]?.change.seq).toBeUndefined()
  })
})

describe('the store stamps each change with its own seq', () => {
  it('single writes carry the seq of their own log entry', async () => {
    const heard: DataChange[] = []
    store.onChange((change) => heard.push(change))
    const a = await store.upsert('chat_item', { kind: 'agent', text: 'one', meta: '{}' })
    const b = await store.upsert('task', { title: 'two' } as never)
    await store.remove('task', b.id)
    expect(heard.map((c) => c.seq)).toEqual([1, 2, 3])
    const page = store.changesAfter(0, 10)
    expect(page.changes.map((c) => [c.id, c.seq])).toEqual([[a.id, 1], [b.id, 3]])
  })

  it('a batch grouped by entity still gives a phone that drops the link anywhere a gap-free resume point', async () => {
    const heard: DataChange[] = []
    store.onChange((change) => heard.push(change))
    await store.batch(async () => {
      // Interleaved: chat rows (more than 40, so a reset with its batch) and tasks between them.
      for (let i = 0; i < 60; i += 1) {
        await store.upsert('chat_item', { kind: 'agent', text: `m${i}`, meta: '{}' })
        if (i % 20 === 0) await store.upsert('task', { title: `t${i}` } as never)
      }
    })
    expect(heard.map((c) => c.entity)).toEqual(['chat_item', 'task', 'task', 'task'])
    const chatEvent = heard[0] as DataChange
    expect(chatEvent.reset).toBe(true)
    expect(chatEvent.batch).toHaveLength(60)
    // The tasks were written at seq 2, 23 and 44: the chat batch (seq 1..63 without those) may only promise up to 1.
    expect(chatEvent.seq).toBe(1)
    expect(chatEvent.batch?.every((each) => each.seq === undefined)).toBe(true)
    expect(heard.map((c) => c.seq)).toEqual([1, 22, 43, 63])
    // Drop the link after any event: catching up from the seq held then gets every change that was not applied.
    for (let cut = 0; cut <= heard.length; cut += 1) {
      const phone = phoneModel()
      for (const change of heard.slice(0, cut)) for (const event of phoneEvents(change, V2)) phone.apply(event)
      const rest = await changesForPhone(store, phone.seq, { page: true, limit: 1000 })
      for (const change of rest.changes ?? []) phone.apply(change)
      expect(phone.seen.size).toBe(63)
    }
  })

  it('a batch that rolled back announces no seq', async () => {
    const heard: DataChange[] = []
    store.onChange((change) => heard.push(change))
    await expect(
      store.batch(async () => {
        await store.upsert('task', { title: 'gone' } as never)
        throw new Error('no')
      }),
    ).rejects.toThrow('no')
    expect(heard).toHaveLength(1)
    expect(heard[0]?.seq).toBeUndefined()
  })

  it('a sync page from another node carries each row its own seq', async () => {
    const other = new Store(join(dir, 'other.db'))
    try {
      for (let i = 0; i < 5; i += 1) await other.upsert('chat_item', { kind: 'agent', text: `r${i}`, meta: '{}' })
      const heard: DataChange[] = []
      store.onChange((change) => heard.push(change))
      await store.applyRemote(other.changesAfter(0, 50).changes, 'peer')
      expect(heard.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5])
    } finally {
      other.close()
    }
  })
})

describe('a batch reaches a phone row by row', () => {
  const row = (id: string, meta = '{}', kind = 'agent'): DataChange => ({ entity: 'chat_item', row: { id, kind, text: id, meta } as never, seq: 3 })

  it('kept rows one by one, only the last with the batch seq; helper steps left out', () => {
    const events = phoneEvents({ entity: 'chat_item', reset: true, seq: 40, batch: [row('a'), row('s', JSON.stringify({ helper: 'h' }), 'activity'), row('b')] }, V2)
    expect(events.map((e) => (e.row as { id: string }).id)).toEqual(['a', 'b'])
    expect(events.map((e) => e.seq)).toEqual([undefined, 40])
    expect(events.some((e) => e.reset === true)).toBe(false)
  })

  it('a batch past the cap, a bare reset, and a legacy device still get a reset without a seq', () => {
    const big = Array.from({ length: PHONE_BATCH_MAX + 1 }, (_, i) => row(`r${i}`))
    expect(phoneEvents({ entity: 'chat_item', reset: true, seq: 9, batch: big }, V2)).toEqual([{ entity: 'chat_item', reset: true }])
    expect(phoneEvents({ entity: 'chat_item', reset: true, seq: 9 }, V2)).toEqual([{ entity: 'chat_item', reset: true }])
    expect(phoneEvents({ entity: 'chat_item', reset: true, seq: 9, batch: [row('a')] }, parsePrefs(null))).toEqual([{ entity: 'chat_item', reset: true }])
  })
})

describe('catch-up pages instead of resetting', () => {
  it('a day of changes is answered in pages, gap-free, with more until the end', async () => {
    await store.batch(async () => {
      for (let i = 0; i < 900; i += 1) {
        await store.upsert('chat_item', { kind: 'activity', text: `step ${i}`, meta: JSON.stringify({ helper: 'h' }) })
        if (i % 3 === 0) await store.upsert('chat_item', { kind: 'agent', text: `reply ${i}`, meta: '{}' })
      }
    })
    const got: string[] = []
    let seq = 0
    let calls = 0
    for (;;) {
      const answer = await changesForPhone(store, seq, sinceOpts({ page: true, limit: 70 }))
      calls += 1
      expect(answer.reset).toBeUndefined()
      expect(answer.seq).toBeGreaterThanOrEqual(seq)
      for (const change of answer.changes ?? []) got.push((change.row as { text: string }).text)
      seq = answer.seq
      if (answer.more !== true) break
    }
    expect(got).toHaveLength(300)
    expect(new Set(got).size).toBe(300)
    expect(calls).toBe(5)
    expect(seq).toBe(store.logSeq())
  })

  it('an older phone asking once gets everything far past the old 3,000-entry cap, and a reset only past the kept cap', async () => {
    await store.batch(async () => {
      for (let i = 0; i < 3_500; i += 1) await store.upsert('chat_item', { kind: 'activity', text: `s${i}`, meta: JSON.stringify({ helper: 'h' }) })
      for (let i = 0; i < 10; i += 1) await store.upsert('chat_item', { kind: 'agent', text: `r${i}`, meta: '{}' })
    })
    const once = await changesForPhone(store, 0)
    expect(once.reset).toBeUndefined()
    expect(once.changes).toHaveLength(10)
    await store.batch(async () => {
      for (let i = 0; i <= SINCE_MAX_KEPT; i += 1) await store.upsert('task', { title: `t${i}` } as never)
    })
    expect((await changesForPhone(store, 0)).reset).toBe(true)
    expect((await changesForPhone(store, 0, { page: true })).reset).toBeUndefined()
  })

  it('a seq this computer never gave is read afresh', async () => {
    await store.upsert('task', { title: 'a' } as never)
    expect((await changesForPhone(store, 99, { page: true })).reset).toBe(true)
    expect((await changesForPhone(store, -1)).reset).toBe(true)
  })
})

describe('a page of the main chat between two points', () => {
  it('pages back from `before` down to `after` and says when the hole is filled', async () => {
    const t0 = 1_000_000
    await store.batch(async () => {
      for (let i = 0; i < 50; i += 1) await store.upsert('chat_item', { kind: i % 2 === 0 ? 'user' : 'agent', text: `m${i}`, meta: '{}', createdAt: t0 + i * 10 })
    })
    // The phone holds m0..m9 (newest t0+90) and, after a reset, m40..m49 (oldest t0+400): it fills m10..m39.
    const filled: string[] = []
    let before: number | undefined = t0 + 400
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await store.phoneChatPage(before, 12, t0 + 90)
      filled.unshift(...page.rows.map((r) => r.text))
      if (!page.more) break
      before = page.next
    }
    expect(filled).toEqual(Array.from({ length: 30 }, (_, i) => `m${i + 10}`))
  })

  it('a walk stopped by a long stretch of helper steps says there is more and where to go on', async () => {
    const t0 = 2_000_000
    await store.batch(async () => {
      await store.upsert('chat_item', { kind: 'user', text: 'old', meta: '{}', createdAt: t0 })
      for (let i = 1; i <= 40_100; i += 1) await store.upsert('chat_item', { kind: 'activity', text: 's', meta: '{"helper":"h"}', createdAt: t0 + i })
    })
    const first = await store.phoneChatPage(undefined, 20)
    expect(first.rows).toHaveLength(0)
    expect(first.more).toBe(true)
    expect(typeof first.next).toBe('number')
    const second = await store.phoneChatPage(first.next, 20)
    expect(second.rows.map((r) => r.text)).toEqual(['old'])
    expect(second.more).toBe(false)
  }, 120_000)
})

describe('reply wakes', () => {
  it('a reply that comes in a sync page wakes once; an old one or a routine report does not', async () => {
    const sent: Array<{ name: string; payload: { id: string } }> = []
    const off = startReplyWake({
      store: store as never,
      host: { emitToPhones: (name, payload) => void sent.push({ name, payload: payload as { id: string } }), addRpc: () => undefined },
    })
    try {
      const other = new Store(join(dir, 'pc.db'))
      try {
        for (let i = 0; i < 45; i += 1) await other.upsert('chat_item', { kind: 'activity', text: `s${i}`, meta: JSON.stringify({ helper: 'h' }) })
        const reply = await other.upsert('chat_item', { kind: 'agent', text: 'from the PC turn', meta: JSON.stringify({ visibility: 'foreground' }) })
        await other.upsert('chat_item', { kind: 'agent', text: 'routine report', meta: JSON.stringify({ visibility: 'background' }) })
        await other.upsert('chat_item', { kind: 'agent', text: 'yesterday', meta: '{}', createdAt: Date.now() - REPLY_WAKE_MAX_AGE_MS - 1 })
        await store.applyRemote(other.changesAfter(0, 100).changes, 'pc')
        await store.applyRemote(other.changesAfter(0, 100).changes, 'pc')
        expect(sent.map((s) => [s.name, s.payload.id])).toEqual([[REPLY_WAKE_EVENT, reply.id]])
      } finally {
        other.close()
      }
    } finally {
      off()
    }
  })

  it('reads the row rules alone', () => {
    const now = 10_000_000
    expect(replyWakeOf({ id: 'a', kind: 'agent', text: ' hi ', meta: '{}', createdAt: now }, now)).toEqual({ id: 'a', chat: 'main', text: 'hi', at: now })
    expect(replyWakeOf({ id: 'a', kind: 'agent', text: '', meta: '{}', createdAt: now }, now)).toBeNull()
    expect(replyWakeOf({ id: 'a', kind: 'agent', text: 'x', meta: JSON.stringify({ chat: 'p' }), createdAt: now }, now)).toBeNull()
    expect(replyWakeOf({ id: 'a', kind: 'notice', text: 'x', meta: '{}', createdAt: now }, now)).toBeNull()
  })
})
