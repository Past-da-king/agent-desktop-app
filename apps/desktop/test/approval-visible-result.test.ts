import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, providerFor, type ChatEvent, type Settings } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { cardFailText } from '../src/renderer/lib/cards'
import { Runner, type RunnerDeps } from '../src/main/runtime/runner'
import { ActsForMe } from '../src/main/runtime/acts-for-me'
import { buildToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

/**
 * 11 Dec 2026: pressing Approve on a card did nothing at all when the card had already been decided on another
 * device, or had closed itself. Every press now ends in one of two ways: the decision lands once, or the card says
 * why it could not (and nothing was done).
 */

let store: Store | null = null
let fake: FakeAi | null = null
const runners: Runner[] = []
const actsList: ActsForMe[] = []

afterEach(async () => {
  for (const acts of actsList.splice(0)) acts.dispose()
  for (const runner of runners.splice(0)) runner.dispose()
  store?.close()
  store = null
  await fake?.close()
  fake = null
})

const READY: Partial<Settings> = { hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }

function makeRunner(existing?: Store) {
  store = existing ?? store ?? new Store(':memory:')
  const database = store
  const deps: RunnerDeps = {
    store: database,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
    secrets: secretsView('test-key'),
    tools: [...buildToolset({ store: database })],
    providerFactory: (_current, key) => (fake === null ? null : providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true })),
    emit: (_event: ChatEvent) => undefined,
    notify: () => undefined,
    isFocused: () => false,
    timeZone: 'UTC',
  }
  const runner = new Runner(deps)
  runners.push(runner)
  const acts = new ActsForMe({
    store: database,
    settings: { get: () => ({ ...DEFAULT_SETTINGS, ...READY, actsForMe: true }) },
    decide: async (id, decision, by) => runner.decide(id, decision, by),
    answerQuestion: async (id, answer, by) => runner.answer(id, answer, by),
    postToMain: async () => undefined,
    hasWaiter: () => false,
    liveHelpers: () => new Set(),
    chatRunning: () => true,
    needsYou: () => undefined,
    changed: () => undefined,
  })
  actsList.push(acts)
  return { runner, acts, store: database }
}

const meta = async (database: Store, id: string): Promise<Record<string, unknown>> =>
  JSON.parse((await database.get('chat_item', id))?.meta ?? '{}') as Record<string, unknown>

async function pendingCard(database: Store): Promise<string> {
  const row = await database.upsert('chat_item', {
    kind: 'approval',
    text: 'Deploy the site',
    meta: JSON.stringify({ summary: 'Deploy the site', details: '', decision: '' }),
  })
  return row.id
}

const ASK_APPROVAL = (_body: unknown, index: number) =>
  index === 0 ? { toolCalls: [{ name: 'request_approval', input: { summary: 'Deploy the site', details: 'npm run deploy' } }] } : { text: 'Done.' }

describe('a press on a card always ends visibly', () => {
  it('a card that closed itself says so instead of doing nothing', async () => {
    fake = await startFakeAi(() => ({ text: 'ok' }))
    const { runner, store: database } = makeRunner()
    const id = await pendingCard(database)
    const before = await meta(database, id)
    await database.upsert('chat_item', {
      id,
      kind: 'approval',
      text: 'Deploy the site',
      meta: JSON.stringify({ ...before, closedAt: Date.now(), closedReason: 'run-ended', closedWhy: 'The helper that asked has finished.' }),
    })
    await expect(runner.decide(id, 'approve', 'desktop')).rejects.toThrow(/already closed: The helper that asked has finished/)
    expect(cardFailText(new Error('Error invoking remote method agent:chat.decide: Error: already closed: The helper that asked has finished. Nothing was done.'))).toBe(
      'Already closed: The helper that asked has finished.',
    )
  })

  it('a card decided on another device tells him by whom, and starts nothing here', async () => {
    fake = await startFakeAi(() => ({ text: 'ok' }))
    const { runner, store: database } = makeRunner()
    const id = await pendingCard(database)
    await runner.decide(id, 'approve', 'phone')
    await expect(runner.decide(id, 'approve', 'desktop')).rejects.toThrow(/already decided: approve by phone/)
    expect(cardFailText(new Error("Error invoking remote method 'agent:chat.decide': Error: already decided: approve by phone"))).toBe('Already decided: approve by phone.')
  })

  it('his own double tap stays quiet and runs the continuation once', async () => {
    fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'request_approval', input: { summary: 'Deploy the site', details: 'npm run deploy' } }] } : { text: 'Carrying on.' }))
    const { runner, store: database } = makeRunner()
    const sending = runner.send('Deploy it').catch(() => undefined)
    const card = await waitFor(async () => (await database.list('chat_item')).find((row) => row.kind === 'approval'))
    await runner.decide(card.id, 'approve', 'desktop')
    await expect(runner.decide(card.id, 'approve', 'desktop')).resolves.toBeUndefined()
    await sending
    await waitFor(async () => (fake?.requests.length ?? 0) >= 2)
    expect((await meta(database, card.id))['decision']).toBe('approve')
  })

  it('a card id that is gone says so', async () => {
    fake = await startFakeAi(ASK_APPROVAL)
    const { runner } = makeRunner()
    await expect(runner.decide('no-such-card', 'approve', 'desktop')).rejects.toThrow(/no longer waiting/)
    expect(cardFailText(new Error('Error invoking remote method agent:chat.decide: Error: no longer waiting: there is no such card any more. Nothing was done.'))).toBe(
      'No longer waiting: there is no such card any more.',
    )
  })

  it('the agent gets the same reason when it answers a card that closed itself', async () => {
    fake = await startFakeAi(() => ({ text: 'ok' }))
    const { acts, store: database } = makeRunner()
    const id = await pendingCard(database)
    const before = await meta(database, id)
    await database.upsert('chat_item', {
      id,
      kind: 'approval',
      text: 'Deploy the site',
      meta: JSON.stringify({ ...before, closedAt: Date.now(), closedReason: 'run-ended', closedWhy: 'The run that asked has ended.' }),
    })
    const result = await acts.answer({ id, action: 'approve', reason: 'Within scope' })
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/closed itself/)
  })
})
