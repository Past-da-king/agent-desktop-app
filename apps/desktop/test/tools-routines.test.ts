import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { AgentProfileInfo } from '@agent/core'

import { Store } from '../src/main/db'
import { routineTools, specProblem, type RoutineProfiles } from '../src/main/tools/routines'
import { buildToolset } from '../src/main/runtime/toolset'
import { testContext, toolNamed } from './support'

let store: Store
const NOW = new Date(2026, 9, 20, 10, 0, 0, 0)
const NOW_MS = NOW.getTime()

beforeEach(() => {
  store = new Store(':memory:')
})

afterEach(() => {
  store.close()
})

function tools() {
  return routineTools(store, () => NOW)
}

/** The profiles a computer would have: General, and two of the person's own (3 Dec 2026). */
const PROFILES: AgentProfileInfo[] = [
  { id: 'general', name: 'General', color: 'graphite', accounts: [], learned: [], browser: '', general: true },
  { id: 'meetings', name: 'Meetings', color: 'iris', accounts: [{ id: 'fathom_1', app: 'fathom', label: 'Fathom' }], learned: [], browser: '', general: false },
  { id: 'work', name: 'Work', color: 'teal', accounts: [], learned: [], browser: '', general: false },
]

function profileLookup(): RoutineProfiles {
  return {
    find: (ref) => {
      const wanted = (ref ?? '').trim()
      if (wanted === '') return null
      return PROFILES.find((each) => each.id === wanted || each.name.toLowerCase() === wanted.toLowerCase()) ?? null
    },
    general: () => PROFILES[0]!,
    all: () => PROFILES,
  }
}

function profiledTools() {
  return routineTools(store, () => NOW, profileLookup())
}

const FUTURE = new Date(NOW_MS + 3_600_000).toISOString()

describe('routine tools', () => {
  it('creates a routine with no approval card and says when it runs', async () => {
    const approvals: string[] = []
    const create = toolNamed(tools(), 'routine_create')

    const result = await create.run(
      {
        name: 'Morning brief',
        kind: 'daily',
        spec: '07:30',
        prompt: 'Read my calendar and tell me the shape of the day.',
      },
      testContext({
        approve: async (summary, details) => {
          approvals.push(`${summary} | ${details ?? ''}`)
          return true
        },
      }),
    )

    expect(approvals).toEqual([])
    expect(result).toContain('created')
    expect(result).toContain('every day at 07:30')

    const rows = await store.list('trigger')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      name: 'Morning brief',
      kind: 'daily',
      spec: '07:30',
      prompt: 'Read my calendar and tell me the shape of the day.',
      enabled: true,
      lastRunAt: null,
      lastResult: '',
    })
  })

  it('creates it even where nobody could approve (a routine run in the background)', async () => {
    const create = toolNamed(tools(), 'routine_create')

    const result = await create.run(
      { name: 'Price watch', kind: 'interval', spec: '120', prompt: 'Check the price.' },
      testContext({ approve: async () => false }),
    )

    expect(result).toContain('created: runs every 120 minutes')
    expect(await store.list('trigger')).toHaveLength(1)
  })

  it('refuses a spec that does not fit its kind', async () => {
    const create = toolNamed(tools(), 'routine_create')
    const ctx = testContext({ approve: async () => true })

    const past = new Date(NOW_MS - 3_600_000).toISOString()
    expect(
      await create.run({ name: 'Late', kind: 'at', spec: past, prompt: 'Too late.' }, ctx),
    ).toContain('in the past')
    expect(
      await create.run({ name: 'Bad clock', kind: 'daily', spec: '7.30', prompt: 'Nope.' }, ctx),
    ).toContain('HH:mm')
    expect(
      await create.run({ name: 'Too often', kind: 'interval', spec: '5', prompt: 'Nope.' }, ctx),
    ).toContain('at least 15')
    expect(
      await create.run({ name: 'Odd kind', kind: 'weekly', spec: 'SUN 18:00', prompt: 'Nope.' }, ctx),
    ).toContain('kind must be')
    expect(await store.list('trigger')).toEqual([])
  })

  it('accepts a future one-off time', () => {
    const future = new Date(NOW_MS + 3_600_000).toISOString()
    expect(specProblem('at', future, NOW_MS)).toBeNull()
    expect(specProblem('daily', '00:00', NOW_MS)).toBeNull()
    expect(specProblem('interval', '15', NOW_MS)).toBeNull()
  })

  it('lists routines with their schedule, paused state and last result', async () => {
    await store.upsert('trigger', {
      name: 'Morning brief',
      kind: 'daily',
      spec: '07:30',
      prompt: 'Read my calendar and tell me the shape of the day.',
      enabled: false,
      lastRunAt: NOW_MS,
      lastResult: 'Two meetings.',
    })
    const list = toolNamed(tools(), 'routine_list')

    const text = await list.run({}, testContext())

    expect(text).toContain('Morning brief')
    expect(text).toContain('[daily 07:30]')
    expect(text).toContain('(paused)')
    expect(text).toContain('Two meetings.')
    expect(await toolNamed(tools(), 'routine_list').run({}, testContext())).not.toBe('No routines.')
  })

  it('deletes a routine and says so when it is already gone', async () => {
    const row = await store.upsert('trigger', {
      name: 'Old routine',
      kind: 'interval',
      spec: '60',
      prompt: 'Check.',
    })
    const remove = toolNamed(tools(), 'routine_delete')

    expect(await remove.run({ id: row.id }, testContext())).toBe('Deleted.')
    expect(await store.list('trigger')).toEqual([])
    expect(await remove.run({ id: row.id }, testContext())).toBe(`No routine #${row.id}.`)
  })

  it('is part of the one toolset the Runner is given', () => {
    const names = buildToolset({ store }).map((tool) => tool.spec.name)
    expect(names).toEqual(expect.arrayContaining(['routine_create', 'routine_list', 'routine_delete']))
  })
})

// A routine's own run works in the profile it names (3 Dec 2026): every kind, not only an event routine's desk.
describe('routine tools: the profile a routine runs in', () => {
  it('keeps the profile on the row for every kind, by its real name', async () => {
    const create = toolNamed(profiledTools(), 'routine_create')
    const ctx = testContext()

    expect(await create.run({ name: 'Scrum notes', kind: 'at', spec: FUTURE, prompt: 'Write up the scrum.', profile: 'meetings' }, ctx)).toContain('Meetings')
    expect(await create.run({ name: 'Inbox', kind: 'daily', spec: '07:30', prompt: 'Sweep.', profile: 'Meetings' }, ctx)).toContain('Meetings')
    expect(await create.run({ name: 'Watch', kind: 'interval', spec: '120', prompt: 'Look.', profile: 'work' }, ctx)).toContain('Work')
    expect(await create.run({ name: 'Mail', kind: 'event', spec: '{"worker":"w_1"}', prompt: 'Desk brief.', profile: 'Meetings' }, ctx)).toContain('Meetings')

    const rows = await store.list('trigger')
    expect(rows.map((row) => [row.kind, row.profile])).toEqual([
      ['at', 'Meetings'],
      ['daily', 'Meetings'],
      ['interval', 'Work'],
      ['event', 'Meetings'],
    ])
  })

  it('keeps General when no profile is named, as before', async () => {
    const create = toolNamed(profiledTools(), 'routine_create')

    await create.run({ name: 'Morning brief', kind: 'daily', spec: '07:30', prompt: 'Read my calendar.' }, testContext())

    const rows = await store.list('trigger')
    expect(rows[0]?.profile ?? '').toBe('')
  })

  it('refuses a profile that is not there, and names the ones there are', async () => {
    const create = toolNamed(profiledTools(), 'routine_create')

    const refused = await create.run(
      { name: 'Scrum notes', kind: 'daily', spec: '07:30', prompt: 'Write up the scrum.', profile: 'Meeting' },
      testContext(),
    )

    expect(refused).toContain('Not created')
    expect(refused).toContain('No profile called "Meeting"')
    expect(refused).toContain('General')
    expect(refused).toContain('Meetings')
    expect(refused).toContain('Work')
    expect(await store.list('trigger')).toEqual([])
  })

  it('inherits the profile of the run that creates it, so a scheduler routine hands its own profile on', async () => {
    const create = toolNamed(profiledTools(), 'routine_create')

    expect(
      await create.run(
        { name: 'Scrum follow-up', kind: 'at', spec: FUTURE, prompt: 'Read the Fathom notes.' },
        testContext({ profile: 'meetings' }),
      ),
    ).toContain('Meetings')
    // Work in a profile, but this one names another: the name wins.
    expect(
      await create.run(
        { name: 'Work job', kind: 'at', spec: FUTURE, prompt: 'Do the work job.', profile: 'Work' },
        testContext({ profile: 'meetings' }),
      ),
    ).toContain('Work')
    // General is never inherited as a profile, and neither is nothing at all.
    expect(
      await create.run({ name: 'Plain', kind: 'daily', spec: '08:00', prompt: 'Plain.' }, testContext({ profile: 'general' })),
    ).not.toContain('profile')
    expect(
      await create.run({ name: 'Plain too', kind: 'daily', spec: '09:00', prompt: 'Plain.' }, testContext()),
    ).not.toContain('profile')

    const rows = await store.list('trigger')
    expect(rows.map((row) => row.profile ?? '')).toEqual(['Meetings', 'Work', '', ''])
  })

  it('says the profile in routine_list, and warns when the one it names is gone', async () => {
    await store.upsert('trigger', { name: 'Scrum notes', kind: 'daily', spec: '07:30', prompt: 'Write up.', profile: 'Meetings' })
    await store.upsert('trigger', { name: 'Old job', kind: 'daily', spec: '08:30', prompt: 'Old.', profile: 'Retired' })

    const text = await toolNamed(profiledTools(), 'routine_list').run({}, testContext())

    // The id is the store's own (a uuid): what matters is the line, with the profile it works in.
    expect(text).toMatch(/#\S+ Scrum notes \[daily 07:30\] \| in Meetings:/)
    expect(text).toContain('its profile Retired is gone: runs in General')
  })

  it('moves a routine to another profile, and back to General, by update', async () => {
    const row = await store.upsert('trigger', { name: 'Scrum notes', kind: 'daily', spec: '07:30', prompt: 'Write up.' })
    const update = toolNamed(profiledTools(), 'routine_update')

    expect(await update.run({ id: row.id, profile: 'meetings' }, testContext())).toContain('runs in the Meetings profile')
    expect((await store.get('trigger', row.id))?.profile).toBe('Meetings')
    expect(await update.run({ id: row.id, profile: 'General' }, testContext())).toContain('runs in General')
    expect((await store.get('trigger', row.id))?.profile ?? '').toBe('')
    // Left out: unchanged, and an unknown name changes nothing.
    expect(await update.run({ id: row.id, profile: 'nothing-called-this' }, testContext())).toContain('No profile called')
    expect((await store.get('trigger', row.id))?.profile ?? '').toBe('')
    expect(await update.run({ id: row.id, enabled: false }, testContext())).toContain('switched off')
  })

  it('runs in the profile of the routine it was made in, even with no profile store (a build that has none)', async () => {
    const create = toolNamed(tools(), 'routine_create')
    const ctx = testContext()

    expect(await create.run({ name: 'Scrum notes', kind: 'daily', spec: '07:30', prompt: 'Write up.', profile: 'Meetings' }, ctx)).toContain('created')
    expect((await store.list('trigger'))[0]?.profile).toBe('Meetings')
  })
})
