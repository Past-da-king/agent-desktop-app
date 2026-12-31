import { afterEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, providerFor } from '@agent/core'
import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { buildToolset } from '../src/main/runtime/toolset'
import { Runner } from '../src/main/runtime/runner'
import { makeSendOnce } from '../src/main/runtime/send-once'
import { settingsView, secretsView } from './support'

let store: Store
let runner: Runner
let fake: FakeAi
afterEach(async () => { runner?.dispose(); store?.close(); await fake?.close() })
it('delivers an actual project turn through the main runner', async () => {
  store = new Store(':memory:')
  await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
  fake = await startFakeAi(() => ({ text: 'Done.' }))
  runner = new Runner({
    store, settings: settingsView({ ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }),
    secrets: secretsView('test-key'), tools: [],
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: () => undefined, notify: () => undefined, isFocused: () => false, timeZone: 'UTC',
  })
  await runner.send('Build it', [], 'pc123456')
  const forwarded = await waitFor(async () => (await store.list('chat_item')).find((row) => row.text.startsWith('[From project Example, chat Build it (pc123456), finished] Done.')))
  expect(forwarded).toBeDefined()
  await waitFor(async () => !runner.state().running && (await store.list('chat_item')).some((row) => row.kind === 'agent' && !row.meta.includes('pc123456')))
  await new Promise((resolve) => setTimeout(resolve, 20))
})

it('reports blocked when the project marks its task blocked', async () => {
  store = new Store(':memory:')
  await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
  await store.upsert('task', { id: 'task1', title: 'Build', status: 'doing' })
  fake = await startFakeAi((_body, index) => index === 0
    ? { toolCalls: [{ name: 'task_update', input: { id: 'task1', status: 'blocked', blocker: 'Need access' } }] }
    : { text: 'Need access.' })
  runner = new Runner({
    store, settings: settingsView({ ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }),
    secrets: secretsView('test-key'), tools: buildToolset({ store }),
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: () => undefined, notify: () => undefined, isFocused: () => false, timeZone: 'UTC',
  })
  await runner.send('Build it', [], 'pc123456')
  const forwarded = await waitFor(async () => (await store.list('chat_item')).find((row) => row.text.startsWith('[From project Example, chat Build it (pc123456), blocked] Need access.')))
  expect(forwarded).toBeDefined()
  await waitFor(async () => !runner.state().running && (await store.list('chat_item')).some((row) => row.kind === 'agent' && !row.meta.includes('pc123456')))
  await new Promise((resolve) => setTimeout(resolve, 20))
})

it('keeps what comes of a message he sent on from another chat out of the main chat', async () => {
  store = new Store(':memory:')
  await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
  fake = await startFakeAi(() => ({ text: 'Done.' }))
  runner = new Runner({
    store, settings: settingsView({ ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }),
    secrets: secretsView('test-key'), tools: [],
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: () => undefined, notify: () => undefined, isFocused: () => false, timeZone: 'UTC',
  })
  const once = makeSendOnce({ exists: async (id) => (await store.get('chat_item', id)) !== null, settleMs: 0 })
  const rows = async (): Promise<string[]> => (await store.list('chat_item')).map((row) => `${row.kind}:${row.meta.includes('pc123456') ? 'project' : 'main'}`).sort()
  await once({ sendId: 'copy-11111111' }, () => runner.send('Look into this', [], 'pc123456'))
  await waitFor(async () => !runner.state('pc123456').running && (await rows()).includes('agent:project'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await rows()).toEqual(['agent:project', 'user:project'])
  // The same words typed in that chat are reported, as before.
  await once({ sendId: 'typed-1111111' }, () => runner.send('Look into this', [], 'pc123456'))
  await waitFor(async () => (await store.list('chat_item')).some((row) => row.id.startsWith('project-end-')))
  await waitFor(async () => !runner.state().running && (await rows()).includes('agent:main'))
  await new Promise((resolve) => setTimeout(resolve, 20))
})
