import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, providerFor, type ChatEvent, type Settings } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { chatCardInfo } from '../src/main/devices/offload-wire'
import { Store } from '../src/main/db'
import { Runner, type MainRoute, type RunnerDeps } from '../src/main/runtime/runner'
import { buildToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

/*
 * 8 Dec 2026: the server ran his main chat and waited on an approval card; he approved on his PC. The PC claimed the
 * decision, found no turn of its own waiting, and started one on "the user approved" (it could not send from there),
 * while the server's waiting turn never heard and reported "The user declined." A card decided where its chat does not
 * run now goes to the brain that runs it.
 */

const stores: Store[] = []
const runners: Runner[] = []
let fake: FakeAi | null = null

afterEach(async () => {
  for (const runner of runners.splice(0)) runner.dispose()
  for (const store of stores.splice(0)) store.close()
  await fake?.close()
  fake = null
})

const READY: Partial<Settings> = { hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }

function makeRunner(): { runner: Runner; store: Store } {
  const store = new Store(':memory:')
  stores.push(store)
  const deps: RunnerDeps = {
    store,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
    secrets: secretsView('test-key'),
    tools: [...buildToolset({ store })],
    providerFactory: (_current, key) => (fake === null ? null : providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true })),
    emit: (_event: ChatEvent) => undefined,
    notify: () => undefined,
    isFocused: () => false,
    timeZone: 'UTC',
  }
  const runner = new Runner(deps)
  runners.push(runner)
  return { runner, store }
}

/** The card as it replicates to the PC: same id and payload. */
async function replicate(from: Store, to: Store, id: string): Promise<void> {
  const row = await from.get('chat_item', id)
  if (row === null) throw new Error('no card')
  await to.upsert('chat_item', { id: row.id, kind: row.kind, text: row.text, meta: row.meta } as never)
}

/** The PC: the main chat is held by the server, and a card decided here is handed to it. */
function pcRoute(server: Runner, sent: Array<{ op: string; item: string; value: string; by: string }>): MainRoute {
  return {
    holder: async () => 'server',
    post: async () => undefined,
    forwardCard: async (_chat, op, item, value, by) => {
      sent.push({ op, item, value, by })
      void server.cardFromElsewhere(op, item, value, by)
      return true
    },
  }
}

const body = (index: number): string => JSON.stringify(fake?.requests[index]?.body ?? '')

describe('a card decided on another device reaches the turn waiting on it', () => {
  it('approved on the PC: the server turn goes on with "approved" and the PC starts no turn of its own', async () => {
    fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'request_approval', input: { summary: 'Send Thiel the invoice', details: 'x' } }] } : { text: 'Sent.' }))
    const server = makeRunner()
    const pc = makeRunner()
    const sent: Array<{ op: string; item: string; value: string; by: string }> = []
    pc.runner.setMainRoute(pcRoute(server.runner, sent))

    const turn = server.runner.send('Email Thiel').catch(() => undefined)
    const card = await waitFor(async () => (await server.store.list('chat_item')).find((row) => row.kind === 'approval'))
    await replicate(server.store, pc.store, card.id)

    await pc.runner.decide(card.id, 'approve', 'DESKTOP')
    await turn

    expect(sent).toEqual([{ op: 'decide', item: card.id, value: 'approve', by: 'DESKTOP' }])
    expect(fake.requests).toHaveLength(2)
    expect(body(1)).toContain('The user approved.')
    expect(body(1)).not.toContain('The user declined.')
    expect(pc.runner.state().running).toBe(false)
  })

  it('no turn waits on the server any more: the server carries on from the decision, once', async () => {
    fake = await startFakeAi(() => ({ text: 'On it.' }))
    const server = makeRunner()
    const pc = makeRunner()
    const sent: Array<{ op: string; item: string; value: string; by: string }> = []
    pc.runner.setMainRoute(pcRoute(server.runner, sent))
    const card = await server.store.upsert('chat_item', { kind: 'approval', text: 'Send Thiel the invoice', meta: JSON.stringify({ summary: 'Send Thiel the invoice', details: '', decision: '' }) })
    await replicate(server.store, pc.store, card.id)

    await pc.runner.decide(card.id, 'approve', 'DESKTOP')
    await waitFor(async () => (fake?.requests.length ?? 0) >= 1 || undefined)
    await waitFor(async () => (server.runner.state().running ? undefined : true))

    expect(fake.requests).toHaveLength(1)
    expect(body(0)).toContain('The user approved your request: Send Thiel the invoice')
    const decided = JSON.parse((await server.store.get('chat_item', card.id))?.meta ?? '{}') as Record<string, unknown>
    expect(decided['decision']).toBe('approve')
  })

  it('a question answered on the PC reaches the server turn asking it', async () => {
    fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'ask_user', input: { question: 'Which account?', options: ['Gmail', 'Outlook'] } }] } : { text: 'Using Gmail.' }))
    const server = makeRunner()
    const pc = makeRunner()
    const sent: Array<{ op: string; item: string; value: string; by: string }> = []
    pc.runner.setMainRoute(pcRoute(server.runner, sent))

    const turn = server.runner.send('Send it').catch(() => undefined)
    const card = await waitFor(async () => (await server.store.list('chat_item')).find((row) => row.kind === 'question'))
    await replicate(server.store, pc.store, card.id)

    await pc.runner.answer(card.id, 'Gmail', 'DESKTOP')
    await turn

    expect(sent.map((s) => s.op)).toEqual(['answer'])
    expect(body(1)).toContain('Gmail')
    expect(fake.requests).toHaveLength(2)
  })

  it('without a route (one computer, or the holder unknown) the card goes on where it was decided, as before', async () => {
    fake = await startFakeAi(() => ({ text: 'Okay.' }))
    const pc = makeRunner()
    const card = await pc.store.upsert('chat_item', { kind: 'approval', text: 'Run the backup', meta: JSON.stringify({ summary: 'Run the backup', details: '', decision: '' }) })
    await pc.runner.decide(card.id, 'approve', 'DESKTOP')
    await waitFor(async () => (fake?.requests.length ?? 0) >= 1 || undefined)
    expect(body(0)).toContain('The user approved your request: Run the backup')
  })

  it('reads the card marker of a forwarded decision', () => {
    expect(chatCardInfo(JSON.stringify({ card: true, by: 'DESKTOP' }))).toEqual({ by: 'DESKTOP' })
    expect(chatCardInfo('')).toBeNull()
    expect(chatCardInfo('{"steer":1}')).toBeNull()
  })
})
