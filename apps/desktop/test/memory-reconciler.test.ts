import { expect, it, vi } from 'vitest'
import { Store } from '../src/main/db'
import { reconcileMemory } from '../src/main/memory/reconciler'

it('rechecks stale access and records a corrected page and one notification', async () => {
  let now = Date.parse('2026-11-14T00:00:00Z')
  const store = new Store(':memory:', () => now)
  try {
    const page = await store.upsert('memory', { title: 'Phumzile Motau has no linked SEI login', body: 'No linked login.', volatility: 'volatile', volatileKind: 'access', verifiedAt: new Date(now).toISOString() })
    now = Date.parse('2026-11-30T00:00:00Z')
    const notify = vi.fn()
    const check = vi.fn(async () => ({ id: page.id, outcome: 'changed' as const, newTitle: 'Phumzile Motau has a linked SEI login', newBody: 'User usr_t23qaesa4vln16hqel2d has been linked since 16 November 2026 to active employee emp_2xma9ydfboh3nnvfhmnt (E0009).', source: 'sei-api', evidence: 'Linked active user.', important: true }))
    await reconcileMemory({ store, check, notify, now: () => now })
    const updated = await store.get('memory', page.id)
    expect(updated?.body).toContain('usr_t23qaesa4vln16hqel2d')
    expect(updated?.title).not.toContain('no linked')
    expect(updated?.source).toBe('sei-api')
    expect(updated?.verifiedAt).toBe(new Date(now).toISOString())
    expect(store.memoryHistory(page.id).map((v) => v.reason)).toContain('reconciler: Linked active user.')
    expect(store.memoryHistory(page.id).some((v) => v.body === 'No linked login.')).toBe(true)
    expect(notify).toHaveBeenCalledTimes(1)
  } finally { store.close() }
})

it('selects only stale open volatile pages, applies verdicts and notifies only important flips', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z')
  const store = new Store(':memory:', () => now)
  try {
    const make = (title: string, extra = {}) => store.upsert('memory', { title, body: title, volatility: 'volatile', volatileKind: 'access', ...extra })
    const confirmed = await make('Confirmed')
    const closed = await make('Closed')
    const unknown = await make('Unknown')
    const quiet = await make('Quiet change')
    await make('Superseded', { supersededBy: 'other' })
    await make('Already closed', { status: 'closed' })
    await make('Stable', { volatility: 'stable' })
    now = Date.parse('2026-11-30T00:00:00Z')
    await make('Fresh')
    const notify = vi.fn()
    const log = vi.fn()
    const check = vi.fn(async (p) => ({ id: p.id, outcome: p.id === confirmed.id ? 'confirmed' as const : p.id === closed.id ? 'closed' as const : p.id === unknown.id ? 'unverifiable' as const : 'changed' as const, newTitle: 'Quiet new title', newBody: 'Quiet new body', source: 'test-source', evidence: 'Evidence', important: p.id !== quiet.id }))
    const verdicts = await reconcileMemory({ store, check, notify, log, now: () => now })
    expect(verdicts).toHaveLength(4)
    expect((await store.get('memory', confirmed.id))?.verifiedAt).toBe(new Date(now).toISOString())
    expect((await store.get('memory', closed.id))?.status).toBe('closed')
    expect((await store.get('memory', unknown.id))?.verifiedAt).toBeUndefined()
    expect((await store.get('memory', quiet.id))?.body).toBe('Quiet new body')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalled()
    expect(store.memoryHistory(closed.id)[0]?.reason).toBe('reconciler: Evidence')
  } finally { store.close() }
})

it('uses one bounded batch and never overwrites an edit made during a source check', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z')
  const store = new Store(':memory:', () => now)
  try {
    const pages = []
    for (let n = 0; n < 12; n++) pages.push(await store.upsert('memory', { title: `Login ${n}`, body: 'Old', volatility: 'volatile', volatileKind: 'access' }))
    now = Date.parse('2026-11-30T00:00:00Z')
    const notify = vi.fn()
    const checkBatch = vi.fn(async (selected) => {
      await store.upsert('memory', { id: selected[0].id, body: 'Newer human edit' })
      return selected.map((page) => ({ id: page.id, outcome: 'changed' as const, newTitle: page.title, newBody: 'Checked', source: 'source', evidence: 'checked', important: true }))
    })
    await reconcileMemory({ store, checkBatch, notify, now: () => now })
    expect(checkBatch).toHaveBeenCalledTimes(1)
    expect(checkBatch.mock.calls[0]?.[0]).toHaveLength(10)
    expect((await store.get('memory', pages[0]!.id))?.body).toBe('Newer human edit')
    expect(notify).toHaveBeenCalledTimes(9)
    expect((await store.get('memory', pages[10]!.id))?.body).toBe('Old')
  } finally { store.close() }
})

it('rejects a competing write at the actual commit boundary', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z')
  const store = new Store(':memory:', () => now)
  try {
    const page = await store.upsert('memory', { title: 'Login', body: 'Old', volatility: 'volatile', volatileKind: 'access' })
    now = Date.parse('2026-11-30T00:00:00Z')
    const original = store.upsert.bind(store)
    let injected = false
    vi.spyOn(store, 'upsert').mockImplementation(async (entity, input, options) => {
      if (entity === 'memory' && options?.memoryVersion !== undefined && !injected) {
        injected = true
        await original('memory', { id: page.id, body: 'Concurrent edit' })
      }
      return original(entity, input, options)
    })
    const notify = vi.fn()
    await reconcileMemory({ store, now: () => now, notify, checkBatch: async () => [{ id: page.id, outcome: 'changed', newTitle: 'Login updated', newBody: 'Stale result', source: 'test', evidence: 'evidence', important: true }] })
    expect((await store.get('memory', page.id))?.body).toBe('Concurrent edit')
    expect(notify).not.toHaveBeenCalled()
  } finally { store.close() }
})
