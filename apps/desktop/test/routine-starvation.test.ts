import { DEFAULT_SETTINGS, type TriggerRow } from '@agent/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { waitFor } from '../../../packages/core/test/helpers'

import { Store } from '../src/main/db'
import type { RoutineRunResult } from '../src/main/runtime/runner'
import { Scheduler, isDue, type RoutineRunner } from '../src/main/runtime/scheduler'
import { routineTools } from '../src/main/tools/routines'
import { testContext, toolNamed } from './support'

/**
 * Scheduled-routine starvation (1 Dec 2026): every routine run went through one serial queue, so the Cosmiprint
 * trend watch (06:30:07 to 07:06:56 UTC on the impetix node) held the Strat CMS daily routine past its 15-minute
 * late window and it was skipped without a word. These tests hold the fix: runs start side by side up to a limit,
 * a late run catches up instead of vanishing, a few-minute time change still fires that day, and the list names the
 * zone of the next fire.
 */

let store: Store

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

const DAY = 86_400_000
/** A local moment on 1 December 2026 (the tests do not depend on the machine's zone). */
const at = (day: number, hour: number, minute: number): number => new Date(2026, 11, day, hour, minute, 0, 0).getTime()

class FakeRunner implements RoutineRunner {
  calls: string[] = []
  prompts: string[] = []
  private readonly gates = new Map<string, Promise<void>>()

  /** The routine holds its run open until the returned release is called. */
  hold(id: string): () => void {
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    this.gates.set(id, gate)
    return () => {
      this.gates.delete(id)
      open()
    }
  }

  async runRoutine(trigger: TriggerRow): Promise<RoutineRunResult> {
    this.calls.push(trigger.id)
    this.prompts.push(trigger.prompt)
    const gate = this.gates.get(trigger.id)
    if (gate !== undefined) await gate
    return { text: 'All quiet.', waiting: false }
  }
}

function daily(id: string, spec: string, overrides: Partial<TriggerRow> = {}): TriggerRow {
  return {
    id,
    name: id,
    kind: 'daily',
    spec,
    prompt: 'Do the daily thing.',
    enabled: true,
    lastRunAt: null,
    lastResult: '',
    createdAt: at(1, 0, 0) - DAY,
    ...overrides,
  }
}

async function save(row: TriggerRow): Promise<void> {
  const { id, ...rest } = row
  await store.upsert('trigger', { id, ...rest })
}

function make(runner: RoutineRunner, now: () => number, maxRoutines?: () => number): Scheduler {
  return new Scheduler({
    store,
    runner,
    now,
    ...(maxRoutines === undefined ? {} : { maxRoutines }),
  })
}

describe('a long routine never starves the others', () => {
  it('starts a second routine while the first one is still running', async () => {
    let clock = at(1, 7, 0)
    await save(daily('trend-watch', '07:00'))
    const runner = new FakeRunner()
    const release = runner.hold('trend-watch')
    const scheduler = make(runner, () => clock)

    const first = scheduler.tick()
    await waitFor(() => (runner.calls.includes('trend-watch') ? true : undefined))

    // Five minutes later, still inside the long run, the next routine's time arrives.
    clock = at(1, 7, 5)
    await save(daily('cms-daily', '07:05'))
    const second = scheduler.tick()

    // It must start now, not after the 40-minute run ends (before: it waited in one queue and was then skipped).
    await waitFor(() => (runner.calls.includes('cms-daily') ? true : undefined), 1_500)
    expect(runner.calls).toEqual(['trend-watch', 'cms-daily'])

    release()
    await Promise.all([first, second])
  })

  it('runs no more than the limit at once, and starts the rest as soon as a slot frees', async () => {
    const clock = at(1, 7, 30)
    for (const id of ['a', 'b', 'c']) await save(daily(id, '07:00'))
    const runner = new FakeRunner()
    const release = new Map(runner.calls.map((id): [string, () => void] => [id, () => undefined]))
    for (const id of ['a', 'b', 'c']) release.set(id, runner.hold(id))
    const scheduler = make(runner, () => clock, () => 2)

    const pass = scheduler.tick()
    await waitFor(() => (runner.calls.length >= 1 ? true : undefined))
    // Two run; the third waits for a free slot instead of being dropped.
    expect(runner.calls).toHaveLength(2)
    release.get(runner.calls[0] ?? 'a')?.()
    // As soon as that slot frees the third starts, without waiting for the next 30-second tick.
    await waitFor(() => (runner.calls.length === 3 ? true : undefined), 1_500)
    for (const id of ['a', 'b', 'c']) release.get(id)?.()
    await pass
    expect(runner.calls.slice(0, 2).sort()).toEqual(['a', 'b'])
    expect(runner.calls[2]).toBe('c')
  })

  it('never runs the same routine twice at once', async () => {
    const clock = at(1, 8, 0)
    await save(daily('one', '07:00'))
    const runner = new FakeRunner()
    const release = runner.hold('one')
    const scheduler = make(runner, () => clock)

    const first = scheduler.tick()
    const second = scheduler.tick()
    await waitFor(() => (runner.calls.length === 1 ? true : undefined))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(runner.calls).toEqual(['one'])
    release()
    await Promise.all([first, second])
    expect(runner.calls).toEqual(['one'])
  })
})

describe('a late run catches up instead of vanishing', () => {
  it('is due well past the old fifteen-minute window', () => {
    // 05:30 UTC on the node, starved by a long run until 07:07.
    const row = daily('cms', '06:30', { lastRunAt: at(1, 6, 30) - DAY })
    expect(isDue(row, at(1, 7, 7))).toBe(true)
    expect(isDue(row, at(1, 23, 50))).toBe(true)
    // It already ran today: not due again.
    expect(isDue({ ...row, lastRunAt: at(1, 6, 31) }, at(1, 7, 7))).toBe(false)
  })

  it('runs the starved routine, and its history says it was late and why', async () => {
    const clock = at(1, 7, 7)
    await save(daily('cms', '06:30', { lastRunAt: at(1, 6, 30) - DAY }))
    const runner = new FakeRunner()
    const scheduler = make(runner, () => clock)

    await scheduler.tick()

    expect(runner.calls).toEqual(['cms'])
    // The run is told it is late, so it can leave out what no longer matters.
    expect(runner.prompts[0]).toMatch(/late/i)
    const saved = await store.get('trigger', 'cms')
    expect(saved?.lastResult).toMatch(/late/i)
    expect(saved?.lastResult).toContain('06:30')
  })

  it('says in the history when whole days were missed, instead of skipping them silently', async () => {
    const clock = at(1, 7, 7)
    // Last run three days ago: the days in between never ran (the app was off).
    await save(daily('cms', '06:30', { lastRunAt: at(1, 6, 30) - 3 * DAY }))
    const runner = new FakeRunner()
    const scheduler = make(runner, () => clock)

    await scheduler.tick()

    expect(runner.calls).toEqual(['cms'])
    expect((await store.get('trigger', 'cms'))?.lastResult).toMatch(/missed|catch/i)
  })
})

describe('changing a daily routine\'s time', () => {
  it('fires today when the new time is still ahead', async () => {
    const clock = at(1, 9, 20)
    await save(daily('brief', '09:40', { lastRunAt: at(1, 9, 0) - DAY }))
    const runner = new FakeRunner()
    const scheduler = make(runner, () => clock)
    await scheduler.tick()
    expect(runner.calls).toEqual([])
    const later = make(runner, () => at(1, 9, 40))
    await later.tick()
    expect(runner.calls).toEqual(['brief'])
  })

  it('catches up when the new time passed by minutes and nothing ran today', async () => {
    // It was 09:00; the person moves it to 09:05 at 09:22 and nothing ran today.
    const clock = at(1, 9, 22)
    await save(daily('brief', '09:05', { lastRunAt: at(1, 9, 0) - DAY }))
    const runner = new FakeRunner()
    const scheduler = make(runner, () => clock)
    await scheduler.tick()
    expect(runner.calls).toEqual(['brief'])
  })

  it('does not run again on the same day it already ran', async () => {
    const clock = at(1, 9, 22)
    await save(daily('brief', '09:05', { lastRunAt: at(1, 8, 55) }))
    const runner = new FakeRunner()
    const scheduler = make(runner, () => clock)
    await scheduler.tick()
    expect(runner.calls).toEqual([])
  })
})

describe('the next fire is shown in the running zone, named', () => {
  it('is a setting with a sane default', () => {
    expect(DEFAULT_SETTINGS.routineRunsAtOnce).toBe(3)
  })

  it('names the zone of the next fire, and the person\'s own zone when it differs', async () => {
    const mod = await import('../src/main/runtime/scheduler')
    const describeNextFire = (mod as unknown as { describeNextFire?: (row: TriggerRow, now: number, opts?: { zone?: string; alsoIn?: string }) => string }).describeNextFire
    expect(typeof describeNextFire).toBe('function')
    if (describeNextFire === undefined) return
    // The CMS routine: daily 05:30, already run today, so tomorrow.
    const row = daily('cms', '05:30', { lastRunAt: Date.UTC(2026, 11, 1, 5, 30) })
    const now = Date.UTC(2026, 11, 1, 7, 7)
    expect(describeNextFire(row, now, { zone: 'UTC' })).toBe('2 Dec 05:30 UTC')
    // The node reads its times in UTC; the person reads South African time. Both, with the zone named.
    expect(describeNextFire(row, now, { routineZone: 'UTC', zone: 'Africa/Johannesburg', alsoIn: 'UTC' })).toBe('2 Dec 07:30 SAST (05:30 UTC)')
  })

  it('the routine list carries the next fire with its zone', async () => {
    const now = new Date(Date.UTC(2026, 11, 1, 7, 7))
    await save(daily('cms routine', '05:30', { lastRunAt: Date.UTC(2026, 11, 1, 5, 30) }))
    const tools = routineTools(store, () => now)
    const listed = String(await toolNamed(tools, 'routine_list').run({}, testContext()))
    expect(listed).toMatch(/next \d{1,2} [A-Z][a-z]{2} \d{2}:\d{2} [A-Z]/)
    // The zone is named, so nobody has to convert it in their head.
    expect(listed).toMatch(/UTC|SAST|GMT/)
  })
})

// The minute arithmetic the notes use stays honest in the zone the routine is read in.
describe('day arithmetic', () => {
  it('counts a local day, not a UTC one', () => {
    expect(at(1, 0, 30) - at(1, 0, 0)).toBe(30 * 60_000)
    expect(at(2, 0, 0) - at(1, 0, 0)).toBe(DAY)
  })
})
