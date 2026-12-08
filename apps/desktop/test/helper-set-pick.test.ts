/**
 * Which AI ONE helper runs on (5 Dec 2026): the Personal mail desk could not come back because its saved model
 * (a plan account) had been switched off, and there was no scoped way to change one helper without changing the
 * person's choice for every helper. `helpers.setPick` does exactly that and nothing else: the row's brief, filter,
 * profile, steps and delivery watermark must come out untouched, and a pick that cannot run is refused.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { providerFor, type Settings } from '@agent/core'

import { Store } from '../src/main/db'
import { HelperManager } from '../src/main/runtime/helpers'
import { buildWorkerToolset } from '../src/main/runtime/toolset'
import { settingsView } from './support'

const CLEANUPS: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const stop of CLEANUPS.splice(0)) await stop()
})

const SETTINGS: Partial<Settings> = {
  hasKey: true,
  mode: 'api_key',
  provider: 'openai',
  model: 'gpt-6.1-terra',
  allowHttp: true,
  notifications: false,
  accounts: [
    { id: 'plan-claude', label: 'Claude plan', kind: 'plan', model: 'sonnet', hasKey: false },
    { id: 'gpt-acct', label: 'Ayanda Pro', kind: 'api', provider: 'openai', model: 'gpt-6.1-terra', hasKey: true },
  ],
  ai: {
    main: { account: 'gpt-acct', model: 'gpt-6.1-terra' },
    helpers: { account: 'gpt-acct', model: 'gpt-6.1-terra' },
    roster: [{ account: 'gpt-acct', model: 'gpt-6.1-terra', goodFor: '' }],
  },
}

const BEFORE = {
  label: 'Desk: Personal mail desk',
  state: 'failed',
  desk: true,
  routine: 'e9e9f682-3914-442e-89ec-2dc8340bb2f1',
  profile: 'Personal-',
  profileId: 'prof-personal',
  deskFilter: { worker: 'w_7aced68b', event: 'personal.*' },
  deskDelivered: [{ key: 'batch-9433b8577335c3a7', at: 1_764_000_000_000 }],
  deskBatch: { key: 'batch-last', at: 1_764_000_100_000 },
  pushes: 702,
  pick: { account: 'plan-claude', model: 'sonnet' },
  modelName: 'Claude plan · sonnet',
  model: 'sonnet',
}

async function harness() {
  const db = new Store(':memory:')
  const manager = new HelperManager({
    store: db,
    settings: settingsView(SETTINGS),
    // A key for whichever account is asked for: brainFor only needs one to exist.
    secrets: { get: () => 'test-key' },
    providerFactory: () => providerFor({ provider: 'openai', key: 'test-key', baseUrl: 'http://127.0.0.1:9', allowHttp: true }),
    workerTools: buildWorkerToolset({ store: db }),
    deliver: () => undefined,
    platform: 'linux',
    timeZone: 'UTC',
  })
  CLEANUPS.push(async () => {
    await manager.stopAll()
    db.close()
  })
  const row = await db.upsert('chat_item', {
    kind: 'helper',
    text: 'You are Ayanda’s standing desk for his personal mail. Keep the brief exactly.',
    meta: JSON.stringify(BEFORE),
  })
  return { db, manager, id: row.id }
}

const metaOf = async (db: Store, id: string) => JSON.parse((await db.get('chat_item', id))?.meta ?? '{}')

describe('helpers.setPick: one helper’s AI, and nothing else', () => {
  it('sets the pick and the name on its card, and leaves the brief, filter, profile, steps and watermark alone', async () => {
    const { db, manager, id } = await harness()
    const said = await manager.setPick(id, 'gpt-acct', 'gpt-6.1-terra')
    expect(said).toContain('now runs on Ayanda Pro · gpt-6.1-terra')

    const meta = await metaOf(db, id)
    expect(meta.pick).toEqual({ account: 'gpt-acct', model: 'gpt-6.1-terra' })
    expect(meta.modelName).toBe('Ayanda Pro · gpt-6.1-terra')
    expect(meta.model).toBe('gpt-6.1-terra')
    // Everything the desk needs to carry on where it stopped, exactly as it was.
    expect(meta.deskFilter).toEqual(BEFORE.deskFilter)
    expect(meta.deskDelivered).toEqual(BEFORE.deskDelivered)
    expect(meta.deskBatch).toEqual(BEFORE.deskBatch)
    expect(meta.profile).toBe(BEFORE.profile)
    expect(meta.profileId).toBe(BEFORE.profileId)
    expect(meta.routine).toBe(BEFORE.routine)
    expect(meta.desk).toBe(true)
    expect(meta.pushes).toBe(BEFORE.pushes)
    expect(meta.label).toBe(BEFORE.label)
    expect((await db.get('chat_item', id))?.text).toContain('standing desk for his personal mail')
  })

  it('is a no-op the second time, and says so', async () => {
    const { manager, id } = await harness()
    await manager.setPick(id, 'gpt-acct', 'gpt-6.1-terra')
    expect(await manager.setPick(id, 'gpt-acct', 'gpt-6.1-terra')).toContain('already runs on')
  })

  it('refuses an unknown helper, an unknown account and a model the account does not have, changing nothing', async () => {
    const { db, manager, id } = await harness()
    expect(await manager.setPick('nope', 'gpt-acct', 'gpt-6.1-terra')).toBe('No helper #nope.')
    expect(await manager.setPick(id, 'ghost', 'gpt-6.1-terra')).toContain('No AI account ghost')
    expect(await manager.setPick(id, 'gpt-acct', 'sonnet')).toContain('is not a model set up for that account')
    expect((await metaOf(db, id)).pick).toEqual(BEFORE.pick)
  })

  it('refuses a plan account this build cannot run, instead of saving a model that would fail on the next run', async () => {
    const { db, manager, id } = await harness()
    expect(await manager.setPick(id, 'plan-claude', 'sonnet')).toContain('cannot run on a plan')
    expect((await metaOf(db, id)).pick).toEqual(BEFORE.pick)
  })

  it('refuses while the helper is working, so a run never changes brain half way', async () => {
    const { db, manager, id } = await harness()
    const runs = (manager as unknown as { runs: Map<string, unknown> }).runs
    runs.set(id, {})
    expect(await manager.setPick(id, 'gpt-acct', 'gpt-6.1-terra')).toContain('is working right now')
    expect((await metaOf(db, id)).pick).toEqual(BEFORE.pick)
    // Not a real run: taken back so the cleanup can stop the manager normally.
    runs.delete(id)
  })
})
