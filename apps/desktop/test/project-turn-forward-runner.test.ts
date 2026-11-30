import { afterEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, providerFor } from '@agent/core'
import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { Runner } from '../src/main/runtime/runner'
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
