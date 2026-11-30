import { expect, it, vi } from 'vitest'
import { Store } from '../src/main/db'
import { ChatIndex } from '../src/main/memory/chat-index'
import { registerMemoryIpc } from '../src/main/memory/ipc'
import { MemoryService } from '../src/main/memory/service'
import { ensureReconcileRoutine } from '../src/main/memory/routine'
import { UpkeepFile } from '../src/main/memory/upkeep-log'
import { Scheduler, isDue } from '../src/main/runtime/scheduler'
import { memoryTools } from '../src/main/tools/memory'
import { testContext, toolNamed } from './support'

it('exposes optional page ids through IPC and the agent tool', async () => {
  const store = new Store(':memory:')
  const index = new ChatIndex(':memory:')
  try {
    const run = vi.fn(async (ids?: string[]) => ids ?? [])
    const service = new MemoryService({ store, index, upkeep: new UpkeepFile(null), complete: async () => '', reconcile: run })
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    registerMemoryIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, service, store })
    expect(await handlers.get('agent:memory.reconcile.run')?.({}, ['one'])).toEqual(['one'])
    const tool = toolNamed(memoryTools(store, undefined, run), 'memory_reconcile')
    expect(await tool.run({ ids: ['two'] }, testContext())).toBe('["two"]')
    expect(run.mock.calls).toEqual([[['one']], [['two']]])
  } finally { index.close(); store.close() }
})

it('runs a missed nightly slot once, quietly, and allows its time to be changed', async () => {
  let now = new Date(2026, 10, 30, 10, 0).getTime()
  const store = new Store(':memory:', () => now)
  try {
    const routine = await ensureReconcileRoutine(store)
    expect(routine).toMatchObject({ spec: '02:30', catchUp: true, enabled: true })
    const run = vi.fn(async () => ({ text: 'done', waiting: false }))
    const notify = vi.fn()
    const scheduler = new Scheduler({ store, now: () => now, runner: { runRoutine: run }, runBuiltin: run, notifyRoutine: notify })
    scheduler.start()
    await scheduler.tick()
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()
    await store.upsert('trigger', { id: routine!.id, spec: '11:00' })
    now += 24 * 60 * 60 * 1000
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(1)
    now += 60 * 60 * 1000
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(2)
    scheduler.stop()
  } finally { store.close() }
})

it('backs off a rate-limited built-in instead of retrying immediately', async () => {
  let now = new Date(2026, 10, 30, 10, 0).getTime()
  const store = new Store(':memory:', () => now)
  try {
    await ensureReconcileRoutine(store)
    const run = vi.fn().mockRejectedValueOnce(new Error('429 rate limit')).mockResolvedValue({ text: 'done', waiting: false })
    const notify = vi.fn()
    const scheduler = new Scheduler({ store, now: () => now, runner: { runRoutine: run }, runBuiltin: run, notifyRoutine: notify })
    scheduler.start()
    await scheduler.tick()
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(1)
    now += 5 * 60_000
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()
    scheduler.stop()
  } finally { store.close() }
})

it('catches up the previous missed slot before the next nightly slot', async () => {
  const created = new Date(2026, 10, 28, 10, 0).getTime()
  const store = new Store(':memory:', () => created)
  try {
    const routine = await ensureReconcileRoutine(store)
    const early = new Date(2026, 10, 30, 1, 0).getTime()
    expect(isDue(routine!, early)).toBe(true)
    expect(isDue({ ...routine!, lastRunAt: early }, early)).toBe(false)
  } finally { store.close() }
})
