import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { BrowserBounds, BrowserState } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { AccountService } from '../src/main/account'
import { Store } from '../src/main/db'
import { registerIpc, type BrowserControl, type IpcMainLike } from '../src/main/ipc'
import type { HelperHost } from '../src/main/runtime/helpers'
import { Runner } from '../src/main/runtime/runner'
import { buildToolset } from '../src/main/runtime/toolset'
import { Secrets, type SafeStorageLike } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { CHANNELS, EVENTS } from '../src/shared/channels'

type Handler = (event: unknown, ...args: unknown[]) => unknown

let dir = ''
let store: Store
let settings: SettingsStore
let secrets: Secrets
let account: AccountService
let runner: Runner
let handlers: Map<string, Handler>
let sent: Array<{ channel: string; payload: unknown }>
let dispose: (() => void) | null = null
let fakeAi: FakeAi | null = null
let windowCalls: string[]
let routineRuns: string[]
let browserCalls: string[]
let browserBounds: BrowserBounds | null
let helperCalls: string[]

const browserState: BrowserState = {
  url: 'https://example.com/',
  title: 'Example',
  tabs: [{ id: 'tab-1', title: 'Example', url: 'https://example.com/', active: true }],
  visible: true,
  agentActive: true,
  needsUser: false,
  handoffReason: '',
}

const storage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-ipc-'))
  store = new Store(join(dir, 'agent.db'))
  settings = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test-machine' })
  secrets = new Secrets(join(dir, 'secrets'), storage)
  account = new AccountService(store, settings, secrets, { autoStart: false })
  handlers = new Map()
  sent = []
  windowCalls = []
  routineRuns = []
  browserCalls = []
  browserBounds = null
  helperCalls = []

  const helpers: HelperHost = {
    delegate: async () => '',
    steer: async () => '',
    push: async () => '',
    status: async () => '',
    stop: async (id) => {
      helperCalls.push(id)
      return true
    },
    stopAll: async () => {
      helperCalls.push('all')
      return 2
    },
    live: () => [],
  }

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    },
  }

  const browser: BrowserControl = {
    setBounds(bounds) {
      browserBounds = bounds
      browserCalls.push('setBounds')
    },
    state() {
      return browserState
    },
    async back() {
      browserCalls.push('back')
    },
    async reload() {
      browserCalls.push('reload')
    },
    selectTab(id) {
      browserCalls.push(`selectTab:${id}`)
    },
    closeTab(id) {
      browserCalls.push(`closeTab:${id}`)
    },
    takeOver() {
      browserCalls.push('takeOver')
    },
    giveBack() {
      browserCalls.push('giveBack')
    },
    async openInSystem() {
      browserCalls.push('openInSystem')
    },
  }

  runner = new Runner({
    store,
    settings,
    secrets,
    tools: buildToolset({ store }),
    providerFactory: () => null,
    emit: (event) => sent.push({ channel: EVENTS.chat, payload: event }),
  })

  dispose = registerIpc({
    store,
    settings,
    secrets,
    account,
    chat: runner,
    routines: {
      runNow: async (id) => {
        routineRuns.push(id)
      },
    },
    browser,
    helpers,
    ipcMain,
    windows: {
      minimize: () => windowCalls.push('minimize'),
      toggleMaximize: () => windowCalls.push('toggleMaximize'),
      close: () => windowCalls.push('close'),
      isMaximized: () => true,
    },
    broadcast: (channel, payload) => sent.push({ channel, payload }),
    dialogs: {
      pickFiles: async () => [{ path: '/tmp/report.txt', name: 'report.txt', mime: 'text/plain' }],
      pickFolder: async () => '/tmp/box',
    },
  })
})

afterEach(async () => {
  dispose?.()
  dispose = null
  runner.dispose()
  account.dispose()
  store.close()
  await fakeAi?.close()
  fakeAi = null
  rmSync(dir, { recursive: true, force: true })
})

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel)
  if (handler === undefined) throw new Error(`no handler for ${channel}`)
  return handler({}, ...args)
}

/** The methods the renderer can call: everything except its local `on*` subscriptions. */
const METHODS: Record<string, string[]> = {
  settings: ['get', 'save', 'providers', 'setApiKey', 'checkKey', 'checkCli', 'cliLogin', 'reset'],
  account: ['signIn', 'signOut', 'firstSync', 'syncNow', 'status'],
  data: ['list', 'upsert', 'remove'],
  chat: ['send', 'stop', 'state', 'answer', 'decide', 'tap'],
  routines: ['runNow'],
  browser: [
    'setBounds',
    'state',
    'back',
    'reload',
    'selectTab',
    'closeTab',
    'takeOver',
    'giveBack',
    'openInSystem',
    'attach',
  ],
  helpers: ['stop', 'stopAll', 'cards'],
  apps: ['status', 'setKey', 'catalog', 'connect', 'disconnect', 'setRules', 'learned', 'removeLearned', 'setTrusted', 'setAskFirst'],
  profiles: ['list', 'create', 'update', 'remove', 'setMember'],
  window: ['minimize', 'toggleMaximize', 'close', 'isMaximized', 'show'],
  files: ['pick', 'pickFolder', 'thumbnail'],
  system: ['info'],
  shell: ['openExternal', 'reveal'],
}

describe('registerIpc', () => {
  it('registers a handler for every AgentApi method', () => {
    for (const [group, methods] of Object.entries(METHODS)) {
      const channels = CHANNELS[group as keyof typeof CHANNELS] as unknown as Record<string, string>
      for (const method of methods) {
        const channel = channels[method]
        expect(channel, `${group}.${method} has no channel`).toBeTypeOf('string')
        expect(handlers.has(channel!), `${group}.${method} has no handler`).toBe(true)
      }
    }
    for (const [method, channel] of Object.entries(CHANNELS.settings.accounts)) {
      expect(handlers.has(channel), `settings.accounts.${method} has no handler`).toBe(true)
    }
  })

  it('answers profiles plainly without connected apps, and rejects bad input', async () => {
    expect(await invoke(CHANNELS.profiles.list)).toEqual([])
    expect(await invoke(CHANNELS.profiles.create, { name: 'Work' })).toEqual({ ok: false, message: 'Not available in this build.' })
    await expect(invoke(CHANNELS.profiles.setMember, 'p1', 'ca_1', 'yes')).rejects.toThrow('Invalid member')
    expect(EVENTS.profiles).toBe('agent:evt:profiles.changed')
  })

  it('round trips settings and broadcasts the change', async () => {
    const read = await invoke(CHANNELS.settings.get)
    expect(read).toMatchObject({ deviceName: 'test-machine', theme: 'system' })

    const saved = await invoke(CHANNELS.settings.save, { theme: 'dark', userName: 'Sam' })
    expect(saved).toMatchObject({ theme: 'dark', userName: 'Sam' })
    expect(settings.get().theme).toBe('dark')

    expect(sent.some((event) => event.channel === EVENTS.settings)).toBe(true)
  })

  it('bounds local list and where in SQLite, including v2 and subsequent pages', async () => {
    for (let i = 1; i <= 5; i++) await store.upsert('chat_item', { kind: 'report', text: String(i), createdAt: i, meta: '{"markdown":"body"}' })
    const page = (opts: object) => invoke(CHANNELS.data.list, 'chat_item', opts)
    expect(await page({ v: 2, limit: 2 })).toMatchObject([{ text: '4' }, { text: '5' }])
    expect(await page({ limit: 2, offset: 2 })).toMatchObject([{ text: '2' }, { text: '3' }])
    expect(await invoke(CHANNELS.data.where, 'chat_item', { limit: 1, offset: 1, kind: 'report' })).toMatchObject([{ text: '2' }])
    await expect(page({ limit: 0 })).rejects.toThrow(/limit/i)
    await expect(page({ limit: -1 })).rejects.toThrow(/limit/i)
  })

  it('refuses oversized IPC reads and keeps serving smaller pages', async () => {
    for (let i = 0; i < 3; i++) await store.upsert('chat_item', { kind: 'report', text: 'é'.repeat(750_000) })
    for (const channel of [CHANNELS.data.list, CHANNELS.data.where]) {
      await expect(invoke(channel, 'chat_item', { limit: 3 })).rejects.toThrow(/smaller page/)
      expect(await invoke(channel, 'chat_item', { limit: 1 })).toHaveLength(1)
    }
  })

  it('rejects a single oversized row in a read worker without retrying an unbounded query', async () => {
    await store.upsert('chat_item', { kind: 'report', text: 'z'.repeat(4_000_100), createdAt: 1 })
    expect(store.startReader()).toBe(true)
    await expect(invoke(CHANNELS.data.list, 'chat_item', { limit: 1 })).rejects.toThrow(/smaller page/)
    await store.upsert('chat_item', { kind: 'report', text: 'ok', createdAt: 2 })
    expect(await invoke(CHANNELS.data.list, 'chat_item', { limit: 1 })).toMatchObject([{ text: 'ok' }])
  })

  it('creates, lists and removes data, notifying the renderer each time', async () => {
    const created = (await invoke(CHANNELS.data.upsert, 'memory', {
      title: 'A fact',
      body: 'The sky is blue',
      kind: 'fact',
    })) as { id: string; title: string }

    expect(created.title).toBe('A fact')
    const list = (await invoke(CHANNELS.data.list, 'memory')) as Array<{ id: string }>
    expect(list.map((row) => row.id)).toEqual([created.id])

    await invoke(CHANNELS.data.remove, 'memory', created.id)
    expect(await invoke(CHANNELS.data.list, 'memory')).toEqual([])
    // The person's own edits from the window are kept in the page's history, as theirs.
    expect(store.memoryHistory(created.id).map((v) => [v.n, v.by, v.changed])).toEqual([
      [2, 'you', ['deleted']],
      [1, 'you', ['created']],
    ])
    expect(sent.filter((event) => event.channel === EVENTS.data)).toHaveLength(2)
  })

  it('rejects a bad entity and a row that is not an object', async () => {
    await expect(invoke(CHANNELS.data.list, 'not-an-entity')).rejects.toThrow('Unknown entity')
    await expect(invoke(CHANNELS.data.upsert, 'memory', 'nope')).rejects.toThrow(
      'row must be an object',
    )
  })

  it('checks a key against a real local provider server and explains a 401', async () => {
    fakeAi = await startFakeAi((_body, index) =>
      index === 0 ? { text: 'OK' } : { status: 401, text: 'invalid x-api-key' },
    )
    await invoke(CHANNELS.settings.save, {
      provider: 'anthropic',
      model: 'test-model',
      baseUrl: fakeAi.url,
    })
    await invoke(CHANNELS.settings.setApiKey, 'sk-local-test')

    expect(await invoke(CHANNELS.settings.checkKey)).toEqual({ ok: true, message: 'That key works.' })

    expect(await invoke(CHANNELS.settings.checkKey)).toEqual({
      ok: false,
      message: 'That key was not accepted.',
    })
  })

  it('sets the browser rectangle, reports its state and drives its controls', async () => {
    await invoke(CHANNELS.browser.setBounds, { x: 10, y: 20, width: 320, height: 480, visible: true })
    expect(browserBounds).toEqual({ x: 10, y: 20, width: 320, height: 480, visible: true })
    expect(await invoke(CHANNELS.browser.state)).toEqual(browserState)

    await invoke(CHANNELS.browser.back)
    await invoke(CHANNELS.browser.reload)
    await invoke(CHANNELS.browser.selectTab, 'tab-1')
    await invoke(CHANNELS.browser.closeTab, 'tab-1')
    await invoke(CHANNELS.browser.takeOver)
    await invoke(CHANNELS.browser.giveBack)
    await invoke(CHANNELS.browser.openInSystem)
    expect(browserCalls).toEqual([
      'setBounds',
      'back',
      'reload',
      'selectTab:tab-1',
      'closeTab:tab-1',
      'takeOver',
      'giveBack',
      'openInSystem',
    ])
  })

  it('rejects a browser rectangle that is not made of sane numbers', async () => {
    await expect(
      invoke(CHANNELS.browser.setBounds, { x: 0, y: 0, width: -2, height: 10, visible: true }),
    ).rejects.toThrow('width must be a number')
    await expect(invoke(CHANNELS.browser.setBounds, 'nope')).rejects.toThrow(
      'browser bounds must be an object',
    )
    await expect(invoke(CHANNELS.browser.selectTab, 7)).rejects.toThrow('tab id must be text')
  })

  it('drives the window controls through the injected window', async () => {
    await invoke(CHANNELS.window.minimize)
    await invoke(CHANNELS.window.toggleMaximize)
    await invoke(CHANNELS.window.close)
    expect(await invoke(CHANNELS.window.isMaximized)).toBe(true)
    expect(windowCalls).toEqual(['minimize', 'toggleMaximize', 'close'])
  })

  it('puts a view on screen for the agent the way a tap does (window.show), and refuses one it does not know', async () => {
    sent.length = 0
    expect(await invoke(CHANNELS.window.show, { view: 'chat', id: 'pc1a2b3c' })).toBe(true)
    expect(await invoke(CHANNELS.window.show, { view: 'chat', id: 'main' })).toBe(true)
    expect(await invoke(CHANNELS.window.show, { view: 'helper', id: 'h_1' })).toBe(true)
    expect(await invoke(CHANNELS.window.show, { view: 'back', id: '' })).toBe(true)
    expect(await invoke(CHANNELS.window.show, { view: 'nowhere', id: '' })).toBe(false)
    expect(await invoke(CHANNELS.window.show, { view: 'helper', id: '' })).toBe(false)
    expect(await invoke(CHANNELS.window.show, { view: 'chat', id: '../x y' })).toBe(false)
    expect(sent.filter((each) => each.channel === EVENTS.route).map((each) => each.payload)).toEqual([
      { view: 'chat', id: 'pc1a2b3c' },
      { view: 'chat', id: '' },
      { view: 'helper', id: 'h_1' },
      { view: 'back', id: '' },
    ])
  })

  it('sends a chat message and answers with a notice when there is no key', async () => {
    await invoke(CHANNELS.chat.send, 'hello', [])
    const items = await store.list('chat_item')
    expect(items[0]).toMatchObject({ kind: 'user', text: 'hello' })
    expect(items.some((item) => item.kind === 'notice' && item.text.includes('Add an AI key'))).toBe(true)
    expect(sent.some((event) => event.channel === EVENTS.chat)).toBe(true)
    expect(await invoke(CHANNELS.chat.state)).toMatchObject({ running: false })
  })

  it('runs a routine on demand and validates its id', async () => {
    await invoke(CHANNELS.routines.runNow, 'routine-1')
    expect(routineRuns).toEqual(['routine-1'])
    await expect(invoke(CHANNELS.routines.runNow, 42)).rejects.toThrow('routine id must be text')
  })

  it('stops helpers through the manager and rejects a bad id', async () => {
    expect(await invoke(CHANNELS.helpers.stop, 'helper-1')).toBe(true)
    expect(await invoke(CHANNELS.helpers.stopAll)).toBe(2)
    expect(helperCalls).toEqual(['helper-1', 'all'])
    await expect(invoke(CHANNELS.helpers.stop, 42)).rejects.toThrow('helper id must be text')
  })

  it('rejects a bad chat message', async () => {
    await expect(invoke(CHANNELS.chat.send, 42)).rejects.toThrow('message must be text')
    await expect(invoke(CHANNELS.chat.decide, 'x', 'maybe')).rejects.toThrow(
      'decision must be approve or decline',
    )
  })

  it('opens the real file and folder pickers through the injected dialogs', async () => {
    expect(await invoke(CHANNELS.files.pick)).toEqual([
      { path: '/tmp/report.txt', name: 'report.txt', mime: 'text/plain' },
    ])
    expect(await invoke(CHANNELS.files.pickFolder)).toBe('/tmp/box')
  })

  it('answers not implemented yet for files when no dialogs are injected', async () => {
    const localHandlers = new Map<string, Handler>()
    const stop = registerIpc({
      store,
      settings,
      secrets,
      account,
      chat: runner,
      ipcMain: {
        handle(channel, listener) {
          localHandlers.set(channel, listener)
        },
      },
      windows: {
        minimize: () => undefined,
        toggleMaximize: () => undefined,
        close: () => undefined,
        isMaximized: () => false,
      },
    })
    try {
      const pick = localHandlers.get(CHANNELS.files.pick)
      if (pick === undefined) throw new Error('no handler for files.pick')
      await expect(pick({})).rejects.toThrow('not implemented yet')
    } finally {
      stop()
    }
  })

  it('reports this machine and only previews files the person picked', async () => {
    const info = (await invoke(CHANNELS.system.info)) as { platform: string; arch: string }
    expect(typeof info.platform).toBe('string')
    expect(info.arch.length).toBeGreaterThan(0)

    expect(await invoke(CHANNELS.files.thumbnail, '/tmp/not-picked.png')).toBeNull()
    await invoke(CHANNELS.files.register, ['/tmp/not-picked.png'])
    expect(await invoke(CHANNELS.files.thumbnail, '/tmp/not-picked.png')).toBeNull()
    await expect(invoke(CHANNELS.files.register, 'nope')).rejects.toThrow('paths must be a list')
  })
})
