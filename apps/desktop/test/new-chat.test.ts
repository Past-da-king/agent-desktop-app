/**
 * New chat, in the main chat and in project chats (8 Dec 2026, Ayanda: "the New chat button must work properly").
 *
 * What was wrong:
 * - New chat on Home (or any page but a project chat) opened a chat in whatever project chat he last had open, because
 *   it read the remembered open chat instead of the page on screen.
 * - A project's New chat wrote the project's chat list back from the copy the page last drew: a chat the main agent had
 *   added since was dropped from the project.
 * - A chat whose rows could not be read counted as empty and was "reused": New chat could land him in an old chat.
 * - Two quick presses made two chats.
 * - New chat pressed on one computer did not start the conversation fresh on the computer that runs the chat: the plan
 *   session there (Claude Code / Codex) resumed the old conversation, so the old context leaked into the new chat.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_SETTINGS, MAIN_CHAT, type ChatItem, type ProjectRow, type Settings } from '@agent/core'

const bridge = vi.hoisted(() => ({
  projects: new Map<string, unknown>(),
  rows: new Map<string, unknown[]>(),
  failWhere: false,
  upserts: [] as Array<{ entity: string; row: Record<string, unknown> }>,
  newChats: [] as Array<{ chat: string; from: string }>,
  slowUpsert: 0,
}))

vi.mock('../src/renderer/bridge', () => ({
  agent: {
    platform: 'web',
    data: {
      list: async (entity: string) => (entity === 'project' ? [...bridge.projects.values()] : []),
      get: async (entity: string, id: string) => (entity === 'project' ? (bridge.projects.get(id) ?? null) : null),
      where: async (_entity: string, where: { chat?: string }) => {
        if (bridge.failWhere) throw new Error('not reachable')
        return bridge.rows.get(where.chat ?? '') ?? []
      },
      upsert: async (entity: string, row: Record<string, unknown>) => {
        if (bridge.slowUpsert > 0) await new Promise((resolve) => setTimeout(resolve, bridge.slowUpsert))
        bridge.upserts.push({ entity, row })
        if (entity === 'project') bridge.projects.set(String(row['id']), { ...(bridge.projects.get(String(row['id'])) as object), ...row })
        return row
      },
    },
    memory: {
      newChat: async (target: { chat: string; from: string }) => {
        bridge.newChats.push(target)
        return { dividerId: 'd1', saving: false }
      },
    },
    chat: {},
  },
  chat: { state: async () => ({ running: false, waiting: [] }), states: async () => [], onEvent: () => () => undefined },
}))

const storage = new Map<string, string>()
vi.stubGlobal('window', {
  location: { hash: '', search: '' },
  localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value), removeItem: (key: string) => void storage.delete(key) },
  matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
  setTimeout,
  clearTimeout,
})

const { useUi } = await import('../src/renderer/state/useUi')
const { useChats } = await import('../src/renderer/state/useChats')
const { startNewChat, startProjectChat } = await import('../src/renderer/lib/chat-actions')
const { resumableSession, CliHost } = await import('../src/main/runtime/cli-host')
const { latestDividerId } = await import('../src/main/memory/chats')

function project(id: string, chats: string[]): ProjectRow {
  return { id, createdAt: 1, updatedAt: 1, name: id, description: '', icon: { glyph: 'code', color: 'iris' }, path: '', profile: '', hidden: false, chats } as unknown as ProjectRow
}

function said(chat: string): ChatItem {
  return { id: `${chat}-u`, kind: 'user', text: 'Hello', meta: JSON.stringify({ chat }), createdAt: 1 } as ChatItem
}

beforeEach(() => {
  bridge.projects.clear()
  bridge.rows.clear()
  bridge.failWhere = false
  bridge.upserts.length = 0
  bridge.newChats.length = 0
  bridge.slowUpsert = 0
  useChats.setState({ open: MAIN_CHAT, runs: {} })
  useUi.setState({ route: { page: 'home' }, back: [] })
})

describe('which chat New chat makes', () => {
  it('on Home it is the main chat, even when the last chat he had open was a project\'s', async () => {
    bridge.projects.set('web', project('web', ['pcweb1']))
    bridge.rows.set('pcweb1', [said('pcweb1')])
    useChats.setState({ open: 'pcweb1' })
    useUi.setState({ route: { page: 'home' } })
    await startNewChat()
    expect(bridge.newChats).toEqual([{ chat: MAIN_CHAT, from: MAIN_CHAT }])
    expect(bridge.upserts).toEqual([])
    expect(useUi.getState().route).toEqual({ page: 'chat', chat: MAIN_CHAT })
  })

  it('with a project chat on screen it is a new chat in that project, opened', async () => {
    bridge.projects.set('web', project('web', ['pcweb1']))
    bridge.rows.set('pcweb1', [said('pcweb1')])
    useUi.getState().navigate({ page: 'chat', chat: 'pcweb1' })
    await startNewChat()
    const written = bridge.upserts.find((each) => each.entity === 'project')
    const chats = written?.row['chats'] as string[]
    expect(chats).toHaveLength(2)
    expect(chats[0]).toBe('pcweb1')
    expect(useChats.getState().open).toBe(chats[1])
    expect(useUi.getState().route).toEqual({ page: 'chat', chat: chats[1] })
    // The chat he left is filed into memory from the new one.
    expect(bridge.newChats).toEqual([{ chat: chats[1], from: 'pcweb1' }])
  })
})

describe('a new project chat', () => {
  it('keeps a chat the main agent added after the page was drawn', async () => {
    // The page drew the project with one chat; the main agent has since started a second one.
    bridge.projects.set('web', project('web', ['pcweb1', 'pcagent']))
    bridge.rows.set('pcweb1', [said('pcweb1')])
    bridge.rows.set('pcagent', [said('pcagent')])
    await startProjectChat(project('web', ['pcweb1']))
    const chats = bridge.upserts.find((each) => each.entity === 'project')?.row['chats'] as string[]
    expect(chats.slice(0, 2)).toEqual(['pcweb1', 'pcagent'])
    expect(chats).toHaveLength(3)
  })

  it('reuses a chat with nothing in it, but never one it cannot read or one at work', async () => {
    bridge.projects.set('web', project('web', ['pcempty']))
    await startProjectChat(project('web', ['pcempty']))
    expect(useChats.getState().open).toBe('pcempty')
    expect(bridge.upserts).toEqual([])

    useChats.setState({ runs: { pcempty: { chat: 'pcempty', running: true } as never } })
    await startProjectChat(project('web', ['pcempty']))
    expect(useChats.getState().open).not.toBe('pcempty')
    expect(bridge.upserts).toHaveLength(1)

    bridge.upserts.length = 0
    useChats.setState({ runs: {} })
    bridge.projects.set('old', project('old', ['pcold']))
    bridge.failWhere = true
    await startProjectChat(project('old', ['pcold']))
    expect(useChats.getState().open).not.toBe('pcold')
    expect(bridge.upserts).toHaveLength(1)
  })

  it('two quick presses make one chat', async () => {
    bridge.projects.set('web', project('web', ['pcweb1']))
    bridge.rows.set('pcweb1', [said('pcweb1')])
    bridge.slowUpsert = 30
    await Promise.all([startProjectChat(project('web', ['pcweb1'])), startProjectChat(project('web', ['pcweb1']))])
    expect(bridge.upserts.filter((each) => each.entity === 'project')).toHaveLength(1)
  })
})

describe('the plan session after New chat, on every computer', () => {
  it('a session saved under an earlier stretch of the chat is not resumed; one saved before stretches were kept is', () => {
    const sessions = { 'claude:main': 's1', 'claude:main#epoch': 'd1', 'codex:main': 's2', 'claude:helper:x': 's3' }
    expect(resumableSession(sessions, 'claude:main', 'd1')).toBe('s1')
    expect(resumableSession(sessions, 'claude:main', 'd2')).toBeNull()
    // No stretch recorded (saved by an older build): adopted.
    expect(resumableSession(sessions, 'codex:main', 'd2')).toBe('s2')
    // A turn that names no stretch (a helper) resumes as before.
    expect(resumableSession(sessions, 'claude:helper:x', undefined)).toBe('s3')
    expect(resumableSession(sessions, 'claude:nothing', 'd1')).toBeNull()
  })

  it('forgetting a thread forgets its stretch too', async () => {
    const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'agent-cli-epoch-'))
    const host = new CliHost(dir, () => ({ ...DEFAULT_SETTINGS }) as Settings, dir)
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ 'claude:main': 's1', 'claude:main#rev': '2', 'claude:main#epoch': 'd1', 'claude:helper:x': 's3' }))
    host.forget('main')
    expect(JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))).toEqual({ 'claude:helper:x': 's3' })
  })

  it('the stretch is the newest divider of the chat', () => {
    const divider = (id: string, createdAt: number): ChatItem => ({ id, kind: 'notice', text: 'New chat', meta: JSON.stringify({ divider: true }), createdAt }) as ChatItem
    expect(latestDividerId([])).toBe('')
    expect(latestDividerId([divider('d1', 5), divider('d2', 9), { id: 'n', kind: 'notice', text: 'Stopped', meta: '{}', createdAt: 20 } as ChatItem])).toBe('d2')
  })
})

describe('the runner names the stretch to the plan', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const clean of cleanups.splice(0)) clean()
  })

  it('a divider synced from another computer starts this computer\'s next turn under a new stretch', async () => {
    const { Store } = await import('../src/main/db')
    const { Runner } = await import('../src/main/runtime/runner')
    const { waitFor } = await import('../../../packages/core/test/helpers')
    const { settingsView, secretsView } = await import('./support')
    const store = new Store(':memory:')
    const epochs: Array<string | undefined> = []
    const cli = {
      turn: async (request: { epoch?: string; onEvent: (event: unknown) => Promise<void> }) => {
        epochs.push(request.epoch)
        await request.onEvent({ type: 'said', text: 'ok' })
        return { text: 'ok' }
      },
    }
    const runner = new Runner({
      store,
      settings: settingsView({ ...DEFAULT_SETTINGS, mode: 'subscription', cli: 'claude', notifications: false, onboarded: true }),
      secrets: secretsView('k'),
      tools: [],
      providerFactory: () => null,
      timeZone: 'UTC',
      classifier: null,
      cli: cli as never,
    })
    cleanups.push(() => {
      runner.dispose()
      store.close()
    })
    await runner.send('The codeword is pineapple')
    await waitFor(() => epochs.length === 1 && !runner.state().running)
    // What replication does with the PC's New chat: the divider row arrives here as it was written there.
    const divider = await store.upsert('chat_item', { kind: 'notice', text: 'New chat', meta: JSON.stringify({ divider: true, at: Date.now() }) })
    await runner.send('What is the codeword?')
    await waitFor(() => epochs.length === 2 && !runner.state().running)
    expect(epochs).toEqual(['', divider.id])
  })
})
