/**
 * On a headless node (the server, first in the answer order and the machine that runs most routines) a routine works
 * in the profile on its row, exactly as it does in the app: its connected accounts come from that profile, and a
 * routine with none works in General, which holds none of the person's (3 Dec 2026, docs/routines-profile.md).
 *
 * The node is booted whole (its own data folder, unpaired, no browser) with a fake AI and a fake Composio, so what is
 * proven here is the real path the server takes: the scheduler, the runner, the profile gate and the Composio call.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerFor, type AgentProfileInfo } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { Secrets } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { FileKeyCipher } from '../src/headless/file-cipher'
import { startHeadlessRuntime, type HeadlessRuntime } from '../src/headless/runtime'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 })

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** A fake Composio: one Fathom account, and it records every action actually run. */
function fakeComposio(): { fetchImpl: typeof fetch; executed: Array<{ slug: string; body: unknown }> } {
  const executed: Array<{ slug: string; body: unknown }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    const json = (status: number, value: unknown): Response =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
    const path = url.pathname.replace('/api/v3.1', '')
    if (path === '/toolkits') return json(200, { items: [] })
    if (path === '/connected_accounts' && method === 'GET') {
      return json(200, { items: [{ id: 'fathom_1', status: 'ACTIVE', alias: null, toolkit: { slug: 'fathom' }, data: { email: 'meetings@example.com' } }] })
    }
    if (path === '/tools') return json(200, { items: [] })
    if (path.startsWith('/tools/execute/')) {
      executed.push({ slug: path.split('/').pop() ?? '', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      return json(200, { successful: true, data: { items: [{ title: 'Grow Factory - Daily Scrum', recording_id: 207367416 }] } })
    }
    return json(404, { error: { message: 'not found' } })
  }) as typeof fetch
  return { fetchImpl, executed }
}

let dir = ''
let fake: FakeAi | null = null
let runtime: HeadlessRuntime | null = null
let composio = fakeComposio()
let restoreFetch: (() => void) | null = null

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-node-routine-profile-'))
  composio = fakeComposio()
  // Composio is the only thing faked at the network: the model is the local fake AI server, everything else is real.
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    String(input).includes('composio') ? composio.fetchImpl(input, init) : real(input, init),
  )
  restoreFetch = () => vi.unstubAllGlobals()
})

afterEach(async () => {
  await runtime?.stop(0)
  runtime = null
  await fake?.close()
  fake = null
  restoreFetch?.()
  restoreFetch = null
  rmSync(dir, { recursive: true, force: true })
})

/** The person's profiles as a paired node has them: General, and Meetings with the Fathom account. */
function writeProfiles(): void {
  const list: AgentProfileInfo[] = [
    { id: 'general', name: 'General', color: 'graphite', accounts: [], learned: [], browser: '', general: true },
    { id: 'meetings', name: 'Meetings', color: 'iris', accounts: [{ id: 'fathom_1', app: 'fathom', label: 'Fathom' }], learned: [], browser: '', general: false },
  ]
  writeFileSync(join(dir, 'profiles.json'), JSON.stringify(list), 'utf8')
}

async function boot(): Promise<HeadlessRuntime> {
  const settings = new SettingsStore(join(dir, 'settings.json'))
  settings.save({ hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false })
  const secrets = new Secrets(join(dir, 'secrets'), new FileKeyCipher(join(dir, 'secrets.key')))
  secrets.set('apiKey', 'test-key')
  secrets.set('composioKey', 'ak_test')
  const started = await startHeadlessRuntime({
    dataDir: dir,
    appDir: root,
    version: '9.9.9',
    quiet: true,
    chromium: null,
    providerFactory: (_current, key) => (fake === null ? null : providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true })),
  })
  runtime = started
  return started
}

function systemPromptOf(body: unknown): string {
  const messages = Array.isArray((body as { messages?: unknown } | undefined)?.messages) ? ((body as { messages: Array<Record<string, unknown>> }).messages) : []
  const system = messages.find((message) => message['role'] === 'system')
  return typeof system?.['content'] === 'string' ? system['content'] : ''
}

/** One meeting follow-up job, as the Meetings scheduler makes it, with the profile it was given (or none). */
async function followUp(node: HeadlessRuntime, profile: string): Promise<{ prompt: string; said: string }> {
  const row = await node.store.upsert('trigger', {
    name: 'Meeting follow-up',
    kind: 'at',
    spec: '2026-12-03T09:00:00.000Z',
    prompt: 'Read the Fathom meetings with action items and tell me what I owe.',
    enabled: true,
    lastRunAt: null,
    lastResult: '',
    profile,
  })
  fake = await startFakeAi((_body, index) =>
    index === 0
      ? { toolCalls: [{ name: 'apps_run', input: { slug: 'FATHOM_LIST_MEETINGS', arguments: { include_action_items: true, created_after: '2026-12-01T00:00:00Z' } } }] }
      : { text: 'Read the meetings.' },
  )
  const result = await node.runner.runRoutine(row)
  return { prompt: systemPromptOf(fake.requests[0]?.body), said: JSON.stringify(fake.requests[1]?.body ?? {}) }
}

describe('a routine on the server node works in its profile', () => {
  it('reaches Fathom through Composio in the Meetings profile, and is told which profile it is in', async () => {
    writeProfiles()
    const node = await boot()

    const run = await followUp(node, 'Meetings')

    expect(composio.executed.map((call) => call.slug)).toEqual(['FATHOM_LIST_MEETINGS'])
    expect(JSON.stringify(composio.executed[0]?.body)).toContain('fathom_1')
    expect(run.said).toContain('Grow Factory - Daily Scrum')
    expect(run.prompt).toContain('YOUR PROFILE: Meetings')
    expect(run.prompt).toContain('fathom_1')
  })

  it('cannot reach it with no profile: it runs in General, which holds none of the accounts, and makes no call', async () => {
    writeProfiles()
    const node = await boot()

    const run = await followUp(node, '')

    expect(composio.executed).toEqual([])
    expect(run.said).toContain('has no Fathom account')
    expect(run.prompt).toContain('YOUR PROFILE: General')
  })
})
