import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, providerFor, schema, type AgentProfileInfo, type Settings, type Tool, type TriggerRow } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { Store } from '../src/main/db'
import { AppsService, COMPOSIO_SECRET } from '../src/main/apps/service'
import { ConnectedAppsFile, LearnedStore } from '../src/main/apps/store'
import { ProfileStore } from '../src/main/apps/profiles'
import { Runner, type RunnerDeps } from '../src/main/runtime/runner'
import { Scheduler } from '../src/main/runtime/scheduler'
import { buildToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView, testContext } from './support'

const READY: Partial<Settings> = {
  hasKey: true,
  mode: 'api_key',
  provider: 'openai',
  model: 'fake-model',
  allowHttp: true,
  notifications: true,
}

/** A fake Composio: one Fathom account, and it records every action actually run. */
function fakeComposio() {
  const state = {
    accounts: [{ id: 'fathom_1', status: 'ACTIVE', alias: null, toolkit: { slug: 'fathom' }, data: { email: 'meetings@example.com' } }],
    executed: [] as Array<{ slug: string; body: unknown }>,
  }
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    const json = (status: number, value: unknown): Response =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
    const path = url.pathname.replace('/api/v3.1', '')
    if (path === '/toolkits') return json(200, { items: [] })
    if (path === '/connected_accounts' && method === 'GET') return json(200, { items: state.accounts })
    if (path === '/tools') return json(200, { items: [] })
    if (path.startsWith('/tools/execute/')) {
      state.executed.push({ slug: path.split('/').pop() ?? '', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      return json(200, { successful: true, data: { items: [{ title: 'Grow Factory - Daily Scrum', recording_id: 207367416 }] } })
    }
    return json(404, { error: { message: 'not found' } })
  }) as typeof fetch
  return { fetchImpl, state }
}

/** What a profile look like to the runner: the person's own, and General. */
function profileInfo(list: AgentProfileInfo[]) {
  return (): { profiles: AgentProfileInfo[]; learnedNames: Record<string, string> } => ({ profiles: list, learnedNames: {} })
}

/** Says which profile the run it belongs to works in, so a test can see what the run was given. */
const probe: Tool = {
  spec: {
    name: 'profile_probe',
    description: 'Say which profile this run works in.',
    schema: schema([], {}),
  },
  run: async (_input, ctx) => `profile=${ctx.profile ?? 'none'}`,
}

function routine(overrides: Partial<TriggerRow> = {}): TriggerRow {
  return {
    id: 'routine-1',
    name: 'Scrum follow-up',
    kind: 'at',
    spec: '2026-12-03T09:00:00.000Z',
    prompt: 'Read the Fathom notes and tell me what I owe.',
    enabled: true,
    lastRunAt: null,
    lastResult: '',
    createdAt: 0,
    ...overrides,
  }
}

let dir = ''
let store: Store | null = null
let fake: FakeAi | null = null
const runners: Runner[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-routine-profile-'))
})

afterEach(async () => {
  for (const runner of runners.splice(0)) runner.dispose()
  store?.close()
  store = null
  await fake?.close()
  fake = null
  rmSync(dir, { recursive: true, force: true })
})

function makeRunner(apps?: AppsService, profiles?: AgentProfileInfo[]) {
  store ??= new Store(':memory:')
  const database = store
  const deps: RunnerDeps = {
    store: database,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
    secrets: secretsView('test-key'),
    tools: [...buildToolset({ store: database, ...(apps === undefined ? {} : { apps }) }), probe],
    providerFactory: (_current, apiKey) =>
      fake === null ? null : providerFor({ provider: 'openai', key: apiKey, baseUrl: fake.url, allowHttp: true }),
    notifyCard: () => undefined,
    isFocused: () => false,
    timeZone: 'UTC',
    ...(profiles === undefined ? {} : { profiles: profileInfo(profiles) }),
  }
  const runner = new Runner(deps)
  runners.push(runner)
  return { runner, store: database }
}

function systemPromptOf(body: Record<string, unknown> | undefined): string {
  const messages = Array.isArray(body?.['messages']) ? (body['messages'] as Array<Record<string, unknown>>) : []
  const system = messages.find((message) => message['role'] === 'system')
  return typeof system?.['content'] === 'string' ? system['content'] : ''
}

async function askProbe(runner: Runner): Promise<{ prompt: string; said: string; text: string }> {
  const sent: string[] = []
  fake = await startFakeAi((_body, index) =>
    index === 0
      ? { toolCalls: [{ name: 'profile_probe', input: {} }] }
      : { text: `done ${sent.length}` },
  )
  const result = await runner.runRoutine(routine({ profile: 'Meetings' }))
  const first = fake.requests[0]?.body
  const second = JSON.stringify(fake.requests[1]?.body ?? {})
  const said = /profile=([a-z_-]+)/i.exec(second)?.[1] ?? ''
  return { prompt: systemPromptOf(first), said, text: result.text }
}

describe('a clock routine works in the profile it names', () => {
  it('gives the run that profile, exactly as a helper or a desk gets it', async () => {
    const profiles: AgentProfileInfo[] = [
      { id: 'general', name: 'General', color: 'graphite', accounts: [], learned: [], browser: '', general: true },
      { id: 'meetings', name: 'Meetings', color: 'iris', accounts: [{ id: 'fathom_1', app: 'fathom', label: 'Fathom' }], learned: [], browser: '', general: false },
    ]
    const { runner } = makeRunner(undefined, profiles)

    const probeRun = await askProbe(runner)

    // The tool context carries the profile's id: the same field helpers and desks run with.
    expect(probeRun.said).toBe('meetings')
    // And the run is told which profile it is in, its accounts included.
    expect(probeRun.prompt).toContain('YOUR PROFILE: Meetings')
    expect(probeRun.prompt).toContain('fathom_1')
  })

  it('runs in General, which holds none of the person\'s accounts, when it names no profile', async () => {
    const profiles: AgentProfileInfo[] = [
      { id: 'general', name: 'General', color: 'graphite', accounts: [], learned: [], browser: '', general: true },
      { id: 'meetings', name: 'Meetings', color: 'iris', accounts: [], learned: [], browser: '', general: false },
    ]
    fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'profile_probe', input: {} }] } : { text: 'done' }))
    const { runner } = makeRunner(undefined, profiles)

    const result = await runner.runRoutine(routine())

    expect(JSON.stringify(fake.requests[1]?.body)).toContain('profile=general')
    expect(systemPromptOf(fake.requests[0]?.body)).toContain('YOUR PROFILE: General')
    expect(systemPromptOf(fake.requests[0]?.body)).toContain('none of the user')
    expect(result.text).not.toContain('Ran in General')
  })

  it('runs in General and says so when the profile it names is gone', async () => {
    fake = await startFakeAi(() => ({ text: 'All quiet.' }))
    const { runner } = makeRunner(undefined, [])

    const result = await runner.runRoutine(routine({ profile: 'Meetings' }))

    expect(result.text).toContain('Ran in General')
    expect(result.text).toContain('no profile called "Meetings"')
    expect(systemPromptOf(fake.requests[0]?.body)).not.toContain('YOUR PROFILE')
  })
})

describe('Composio through the profile (Fathom)', () => {
  function appsWithProfiles(): { apps: AppsService; state: { executed: Array<{ slug: string }> }; profiles: AgentProfileInfo[] } {
    const fakeApi = fakeComposio()
    const profiles = new ProfileStore(join(dir, 'profiles.json'))
    const made = profiles.create('Meetings', [], 'iris')
    if (!made.ok) throw new Error(made.message)
    profiles.setMember(made.value.id, { id: 'fathom_1', app: 'fathom', label: 'meetings@example.com' }, true)
    const values = new Map<string, string>([[COMPOSIO_SECRET, 'ak_test']])
    const apps = new AppsService({
      secrets: {
        get: (name: string) => values.get(name) ?? null,
        set: (name: string, value: string) => void values.set(name, value),
        delete: (name: string) => void values.delete(name),
      },
      profiles,
      file: new ConnectedAppsFile(join(dir, 'connected-apps.json')),
      learned: new LearnedStore(join(dir, 'learned-apps.json')),
      openExternal: async () => undefined,
      fetchImpl: fakeApi.fetchImpl,
      pollMs: 5,
      waitMs: 200,
    })
    apps.setRules('fathom_1', { read: 'allow', change: 'never' })
    return { apps, state: fakeApi.state, profiles: profiles.all() }
  }

  async function runFathomJob(apps: AppsService, profiles: AgentProfileInfo[], profile: string): Promise<{ said: string; text: string }> {
    fake = await startFakeAi((_body, index) =>
      index === 0
        ? {
            toolCalls: [
              {
                name: 'apps_run',
                input: {
                  slug: 'FATHOM_LIST_MEETINGS',
                  arguments: { include_action_items: true, created_after: '2026-12-01T00:00:00Z' },
                },
              },
            ],
          }
        : { text: 'Read the meetings.' },
    )
    const { runner } = makeRunner(apps, profiles)
    const result = await runner.runRoutine(routine({ ...(profile === '' ? { profile: '' } : { profile }) }))
    return { said: JSON.stringify(fake.requests[1]?.body ?? {}), text: result.text }
  }

  it('reaches Fathom through Composio when the routine is in the Meetings profile', async () => {
    const { apps, state, profiles } = appsWithProfiles()

    const run = await runFathomJob(apps, profiles, 'Meetings')

    expect(state.executed.map((call) => call.slug)).toEqual(['FATHOM_LIST_MEETINGS'])
    expect(run.said).toContain('Grow Factory - Daily Scrum')
  })

  it('cannot reach it from General: the same job is refused with no Composio call at all', async () => {
    const { apps, state, profiles } = appsWithProfiles()

    const run = await runFathomJob(apps, profiles, '')

    expect(state.executed).toEqual([])
    expect(run.said).toContain('has no Fathom account')
  })

  it('is the same for a helper in General and a helper in Meetings (the gate the routines now share)', async () => {
    const { apps, state, profiles } = appsWithProfiles()
    const tool = buildToolset({ store: store ?? (store = new Store(':memory:')), apps }).find((each) => each.spec.name === 'apps_run')
    if (tool === undefined) throw new Error('no apps_run')
    const meetings = profiles.find((each) => each.name === 'Meetings')
    if (meetings === undefined) throw new Error('no Meetings profile')

    expect(await tool.run({ slug: 'FATHOM_LIST_MEETINGS', arguments: {} }, testContext({ profile: meetings.id }))).toContain('Grow Factory')
    expect(await tool.run({ slug: 'FATHOM_LIST_MEETINGS', arguments: {} }, testContext({ profile: 'general' }))).toContain('has no Fathom account')
    expect(state.executed).toHaveLength(1)
  })
})

/**
 * The profile is not a special case of one kind: `at`, `daily` and `interval` all reach the run the same way, and the
 * scheduler that starts a due one passes it through untouched (3 Dec 2026, docs/routines-profile.md).
 */
describe('every kind of clock routine works in its profile', () => {
  const profiles: AgentProfileInfo[] = [
    { id: 'general', name: 'General', color: 'graphite', accounts: [], learned: [], browser: '', general: true },
    { id: 'meetings', name: 'Meetings', color: 'iris', accounts: [{ id: 'fathom_1', app: 'fathom', label: 'Fathom' }], learned: [], browser: '', general: false },
  ]

  it('applies it to at, daily and interval alike', async () => {
    const { runner } = makeRunner(undefined, profiles)
    const kinds: Array<{ kind: TriggerRow['kind']; spec: string }> = [
      { kind: 'at', spec: '2026-12-03T09:00:00.000Z' },
      { kind: 'daily', spec: '07:30' },
      { kind: 'interval', spec: '60' },
    ]
    const seen: string[] = []
    for (const each of kinds) {
      fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'profile_probe', input: {} }] } : { text: 'done' }))
      await runner.runRoutine(routine({ id: `routine-${each.kind}`, kind: each.kind, spec: each.spec, profile: 'Meetings' }))
      seen.push(/profile=([a-z_-]+)/i.exec(JSON.stringify(fake.requests[1]?.body ?? {}))?.[1] ?? '')
      await fake.close()
      fake = null
    }
    expect(seen).toEqual(['meetings', 'meetings', 'meetings'])
  })

  it('a due routine the scheduler starts runs in its profile', async () => {
    const { runner, store: database } = makeRunner(undefined, profiles)
    const at = Date.parse('2026-12-03T07:30:00.000Z')
    await database.upsert('trigger', {
      name: 'Morning brief',
      kind: 'daily',
      spec: '07:30',
      prompt: 'Say which profile this run works in.',
      enabled: true,
      lastRunAt: null,
      lastResult: '',
      profile: 'Meetings',
    })
    fake = await startFakeAi((_body, index) => (index === 0 ? { toolCalls: [{ name: 'profile_probe', input: {} }] } : { text: 'done' }))
    const scheduler = new Scheduler({ store: database, runner, now: () => at, timeZone: 'UTC' })

    await scheduler.tick()

    expect(fake.requests).toHaveLength(2)
    expect(JSON.stringify(fake.requests[1]?.body)).toContain('profile=meetings')
    // And the run was told, in its own prompt, whose accounts it has.
    expect(systemPromptOf(fake.requests[0]?.body)).toContain('YOUR PROFILE: Meetings')
  })
})
