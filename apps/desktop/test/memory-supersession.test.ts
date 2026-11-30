import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/main/db'
import { memoryTools } from '../src/main/tools/memory'
import type { DecisionService } from '../src/main/decisions'
import { testContext, toolNamed } from './support'

let store: Store
beforeEach(() => { store = new Store(':memory:'); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T00:00:00Z')) })
afterEach(() => { store.close(); vi.useRealTimers() })
describe('memory supersession', () => {
  it('flags the old access fact, keeps a superseded version, hides it in search, and exposes it on request', async () => {
    const tools = memoryTools(store)
    const save = toolNamed(tools, 'memory_save')
    const search = toolNamed(tools, 'memory_search')
    const get = toolNamed(tools, 'memory_get')
    await save.run({ title: 'Phumzile Motau has no linked SEI login', body: 'No login', topics: 'phumzile', volatility: 'volatile', volatile_kind: 'access', verified_at: '2026-11-14T00:00:00Z' }, testContext())
    const [old] = await store.list('memory')
    expect(await search.run({ query: 'Phumzile' }, testContext())).toContain('STALE')
    const receipt = await save.run({ title: 'Phumzile Motau has an active SEI login', body: 'Verified via SEI API', topics: 'phumzile', source: 'sei-api', supersedes: [old!.id] }, testContext())
    expect(receipt).toContain(old!.id)
    const updated = await store.get('memory', old!.id)
    expect(updated?.supersededBy).toBeTruthy()
    expect(store.memoryHistory(old!.id)[0]?.reason).toContain('superseded by #')
    expect(await search.run({ query: 'Phumzile' }, testContext())).not.toContain(old!.id)
    expect(await search.run({ query: 'Phumzile', include_superseded: true }, testContext())).toContain(old!.id)
    expect(await get.run({ id: old!.id }, testContext())).toContain('SUPERSEDED by #')
  })
  it('reports pinned candidates without superseding them', async () => {
    const save = toolNamed(memoryTools(store), 'memory_save')
    await save.run({ title: 'Pinned old', body: 'old', topics: 'x', pinned: true }, testContext())
    const [old] = await store.list('memory')
    const receipt = await save.run({ title: 'New fact', body: 'new', topics: 'x', supersedes: [old!.id] }, testContext())
    expect(receipt).toContain('Pinned')
    expect((await store.get('memory', old!.id))?.supersededBy).toBeUndefined()
  })
  it('asks the optional decision service about a matching alias and requires a confident contradiction', async () => {
    const old = await store.upsert('memory', { title: 'Old access fact', aliases: 'shared subject', body: 'No login', topics: '' })
    const decide = vi.fn().mockResolvedValue({ answers: { contradiction: { type: 'noul', value: true, confident: true } } })
    const model = { enabled: () => true, decide } as unknown as DecisionService
    const save = toolNamed(memoryTools(store, () => model), 'memory_save')
    await save.run({ title: 'shared subject', body: 'Has login', topics: '' }, testContext())
    expect(decide).toHaveBeenCalledOnce()
    expect((await store.get('memory', old.id))?.supersededBy).toBeTruthy()
  })
  it('loads and searches legacy rows', async () => {
    await store.upsert('memory', { title: 'Legacy note', body: 'legacy body', topics: 'legacy' })
    expect(await toolNamed(memoryTools(store), 'memory_search').run({ query: 'Legacy' }, testContext())).toContain('legacy body')
  })
})
