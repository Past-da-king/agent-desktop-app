/**
 * One pending delivery per desk batch. A desk paused for memory or waiting for a slot used to get another copy of
 * the same event batch on every retry: one PR event reached the GitHub issues desk 234 times (18 to 28 Nov 2026).
 */
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, providerFor, type JsonObject, type Settings } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { Store } from '../src/main/db'
import { HelperManager, type HelperResources } from '../src/main/runtime/helpers'
import { buildWorkerToolset } from '../src/main/runtime/toolset'
import { deskBatchKey } from '../src/main/workers/router'
import { secretsView, settingsView } from './support'

let store: Store | null = null
let fake: FakeAi | null = null
const managers: HelperManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAll()
  store?.close()
  store = null
  await fake?.close()
  fake = null
})

const READY: Partial<Settings> = { ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }

/** Memory is short on this computer: the helper queue is paused (one at a time at most). */
const PAUSED: HelperResources = { short: () => 'memory is low (test)', busy: () => 'memory is low (test)', comfortable: () => 1, onSample: () => () => undefined }

function harness(resources?: HelperResources, settings: Partial<Settings> = READY): HelperManager {
  store = new Store(':memory:')
  const manager = new HelperManager({
    store,
    settings: settingsView(settings),
    secrets: { get: (name) => name === 'apiKey-backup' ? 'test-key' : secretsView('test-key').get(name) },
    providerFactory: () => providerFor({ provider: 'openai', key: 'test-key', baseUrl: fake!.url, allowHttp: true }),
    workerTools: buildWorkerToolset({ store }),
    deliver: () => undefined,
    platform: 'linux',
    timeZone: 'UTC',
    ...(resources === undefined ? {} : { resources }),
  })
  managers.push(manager)
  return manager
}

function occurrences(body: JsonObject, marker: string): number {
  return JSON.stringify(body['messages'] ?? []).split(marker).length - 1
}

const SPEC = { routineId: 'r-issues', name: 'GitHub issues desk', brief: 'Sort issue events.', profile: '', deskId: '' }
const BATCH = '[1 new event] PR-86-EVENT-MARKER opened'

async function deskRows(): Promise<number> {
  return (await store!.list('chat_item')).filter((row) => row.kind === 'helper' && row.meta.includes('"desk":true')).length
}

describe('one pending delivery per desk batch', () => {
  it('a paused desk retried three times gets the batch exactly once', async () => {
    fake = await startFakeAi(() => ({ text: 'QUIET: handled PR 86.' }))
    const manager = harness(PAUSED)
    const key = deskBatchKey(SPEC.routineId, ['ev-86'])
    const spec = { ...SPEC, batchKey: key }
    const first = manager.runDesk(spec, BATCH)
    const retries = [manager.runDesk(spec, BATCH), manager.runDesk(spec, BATCH), manager.runDesk(spec, BATCH)]
    const outcomes = await Promise.all([first, ...retries])
    expect(outcomes.every((each) => each.state === 'done')).toBe(true)
    expect(new Set(outcomes.map((each) => each.deskId)).size).toBe(1)
    expect(await deskRows()).toBe(1)
    const total = fake.requests.reduce((sum, request) => sum + occurrences(request.body, 'PR-86-EVENT-MARKER'), 0)
    expect(total).toBe(1)
  })

  it('an identical batch the desk already finished is not delivered again within the window', async () => {
    fake = await startFakeAi(() => ({ text: 'QUIET: handled.' }))
    const manager = harness()
    const key = deskBatchKey(SPEC.routineId, ['ev-86'])
    const done = await manager.runDesk({ ...SPEC, batchKey: key }, BATCH)
    const calls = fake.requests.length
    const again = await manager.runDesk({ ...SPEC, deskId: done.deskId, batchKey: deskBatchKey(SPEC.routineId, ['ev-86']) }, BATCH)
    expect(again.state).toBe('done')
    expect(again.deskId).toBe(done.deskId)
    expect(fake.requests.length).toBe(calls)
    // A different batch still goes through.
    await manager.runDesk({ ...SPEC, deskId: done.deskId, batchKey: deskBatchKey(SPEC.routineId, ['ev-87']) }, '[1 new event] PR-87-EVENT-MARKER')
    expect(fake.requests.length).toBeGreaterThan(calls)
  })

  it('replays the batch on the configured DeepSeek fallback after a quota failure', async () => {
    fake = await startFakeAi((body) => body['model'] === 'fake-model'
      ? { status: 429, text: 'quota exhausted' }
      : { text: 'QUIET: handled on backup.' })
    const primary = { account: 'default', model: 'fake-model' }
    const backup = { account: 'backup', model: 'deepseek-test', goodFor: '' }
    const manager = harness(undefined, {
      ...READY,
      accounts: [
        { id: 'default', label: 'Primary', kind: 'api', provider: 'openai', model: primary.model, hasKey: true },
        { id: 'backup', label: 'Backup', kind: 'api', provider: 'deepseek', model: backup.model, hasKey: true },
      ],
      ai: { main: primary, helpers: primary, roster: [{ ...primary, goodFor: '' }, backup] },
    })
    const outcome = await manager.runDesk({ ...SPEC, batchKey: deskBatchKey(SPEC.routineId, ['ev-86']) }, BATCH)
    expect(outcome).toMatchObject({ state: 'done', result: 'QUIET: handled on backup.' })
    expect(fake.requests.at(-1)?.body['model']).toBe(backup.model)
    expect(occurrences(fake.requests.at(-1)!.body, 'PR-86-EVENT-MARKER')).toBe(1)
  })

  it('a failed batch retry carries the event key and payload in its latest message', async () => {
    let fail = true
    fake = await startFakeAi((body) => {
      if (JSON.stringify(body['messages'] ?? []).includes('PR-86-EVENT-MARKER') && fail) {
        return { status: 400, text: 'invalid request (test failure)' }
      }
      return { text: 'QUIET: ok.' }
    })
    const manager = harness()
    const made = await manager.runDesk({ ...SPEC, batchKey: deskBatchKey(SPEC.routineId, ['ev-1']) }, '[1 new event] warm-up')
    const key = deskBatchKey(SPEC.routineId, ['ev-86'])
    const spec = { ...SPEC, deskId: made.deskId, batchKey: key }
    const message = `${BATCH} (key ev-86)`
    expect((await manager.runDesk(spec, message)).state).toBe('failed')
    fail = false
    expect((await manager.runDesk(spec, message)).state).toBe('done')
    const last = fake.requests.at(-1)!.body
    const messages = last['messages'] as Array<{ role: string }>
    const retry = JSON.stringify(messages.filter((entry) => entry.role === 'user').at(-1))
    expect(retry).toContain(key)
    expect(retry).toContain(message)
  })

  it('rotates an oversized desk while retaining duplicate-batch protection and its archived history', async () => {
    fake = await startFakeAi(() => ({ text: 'QUIET: handled.' }))
    const manager = harness()
    const first = { ...SPEC, batchKey: deskBatchKey(SPEC.routineId, ['ev-86']) }
    const original = await manager.runDesk(first, BATCH)
    await store!.upsert('turn', {
      thread: `helper-notes:${original.deskId}`,
      json: JSON.stringify({ kind: 'result', text: 'OLD-HISTORY-MARKER'.repeat(14_000) }),
    })

    const next = { ...SPEC, deskId: original.deskId, batchKey: deskBatchKey(SPEC.routineId, ['ev-87']) }
    const outcomes = await Promise.all([
      manager.runDesk(next, 'NEW-BATCH-MARKER'),
      manager.runDesk(next, 'NEW-BATCH-MARKER'),
    ])
    const rotated = outcomes[0]!
    expect(rotated.state).toBe('done')
    expect(rotated.deskId).not.toBe(original.deskId)
    expect(outcomes[1]?.deskId).toBe(rotated.deskId)
    expect(await deskRows()).toBe(2)
    const last = JSON.stringify(fake.requests.at(-1)?.body['messages'])
    expect(last).toContain('Read your desk log')
    expect(last).toContain('NEW-BATCH-MARKER')
    expect(last).not.toContain('PR-86-EVENT-MARKER')

    const calls = fake.requests.length
    const replay = await manager.runDesk({ ...first, deskId: rotated.deskId }, BATCH)
    expect(replay.state).toBe('done')
    expect(fake.requests.length).toBe(calls)
  })

  it('the key ignores event order and differs per routine', () => {
    expect(deskBatchKey('r1', ['a', 'b'])).toBe(deskBatchKey('r1', ['b', 'a']))
    expect(deskBatchKey('r1', ['a'])).not.toBe(deskBatchKey('r2', ['a']))
    expect(deskBatchKey('r1', [])).toBe('')
  })
})
