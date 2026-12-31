/**
 * The 'copy-' mark on a message he sends on to another chat (31 Dec 2026, runtime/send-once.ts): it only keeps the end of
 * that turn from being reported into the main chat. Only a device of his can set it, the chat's own approvals and
 * history are what they are for any message of his, and he still hears that the chat answered.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Attachment, ChatRunInfo, RunState } from '@agent/core'

import { DEFAULT_SETTINGS, providerFor } from '@agent/core'
import { startFakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { REPLY_WAKE_EVENT, startReplyWake } from '../src/main/devices/reply-wake'
import { Runner } from '../src/main/runtime/runner'
import { makeSendOnce } from '../src/main/runtime/send-once'
import { buildToolset } from '../src/main/runtime/toolset'
import { TurnLeases } from '../src/main/runtime/turns'
import { AGENT_EVENT, APP_ACTION_POLICY, appActionTools } from '../src/main/tools/app-actions'
import { secretsView, settingsView } from './support'
import { AccountService } from '../src/main/account'
import { Store } from '../src/main/db'
import { registerIpc, type ChatRunner, type IpcMainLike } from '../src/main/ipc'
import { savePastedFile } from '../src/main/pasted'
import { Secrets, type SafeStorageLike } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { CHANNELS } from '../src/shared/channels'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const storage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
}

let dir = ''
let store: Store
let handlers: Map<string, Handler>
let calls: string[]
let origins: Array<{ text: string; target: string | undefined; origin: unknown }> = []
let dispose: (() => void) | null = null

function invoke(event: unknown, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel)
  if (handler === undefined) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(handler(event, ...args))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-ipc-multi-'))
  store = new Store(join(dir, 'agent.db'))
  const settings = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test-machine' })
  const secrets = new Secrets(join(dir, 'secrets'), storage)
  const account = new AccountService(store, settings, secrets, { autoStart: false })
  handlers = new Map()
  calls = []
  origins = []
  const ipcMain: IpcMainLike = { handle: (channel, listener) => void handlers.set(channel, listener) }
  const chat: ChatRunner = {
    send: async (text: string, _attachments?: Attachment[], target?: string, origin?: unknown) => void origins.push({ text, target, origin }),
    stop: (target?: string) => void calls.push(`stop:${target ?? '-'}`),
    state: (target?: string): RunState => ({ running: target === 'cbusychat0001', waiting: [] }),
    states: (): ChatRunInfo[] => [{ chat: 'cbusychat0001', running: true, waiting: [], alongside: 1 }],
    branch: async (itemId: string) => {
      calls.push(`branch:${itemId}`)
      return 'cnewbranch0001'
    },
    answer: async () => undefined,
    decide: async () => undefined,
    tap: async () => undefined,
  }
  dispose = registerIpc({
    store,
    settings,
    secrets,
    account,
    chat,
    ipcMain,
    windows: { minimize: () => undefined, toggleMaximize: () => undefined, close: () => undefined, isMaximized: () => false },
    pasted: {
      save: async (name, mime, bytes) => savePastedFile(join(dir, 'attachments'), name, mime, bytes),
      clipboardFiles: async () => [{ path: join(dir, 'copied.pdf'), name: 'copied.pdf', mime: 'application/pdf', size: 10 }],
    },
  })
})

afterEach(() => {
  dispose?.()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const from = (kind: string): unknown => ({ sender: null, wire: { deviceId: 'dev_x', origin: { deviceId: 'dev_x', name: 'X', kind, platform: 'linux', screenWidth: 0, canOpenLinks: false, canReceiveFiles: false } } })
const copy = (n: number): Record<string, unknown> => ({ sendId: `copy-0000000${n}`, sentAt: Date.now(), text: `words ${n}`, chat: 'pc123456', attachments: [] })

describe('who can set it', () => {
  it('his window, phone and tablet can; another server and an agent cannot, and nothing is sent', async () => {
    await invoke({}, CHANNELS.chat.sendOnce, copy(1))
    await invoke(from('phone'), CHANNELS.chat.sendOnce, copy(2))
    await invoke(from('tablet'), CHANNELS.chat.sendOnce, copy(3))
    await invoke(from('desktop'), CHANNELS.chat.sendOnce, copy(4))
    expect(origins.map((each) => each.text)).toEqual(['words 1', 'words 2', 'words 3', 'words 4'])
    await expect(invoke(from('server'), CHANNELS.chat.sendOnce, copy(5))).rejects.toThrow('Only he')
    await expect(invoke(AGENT_EVENT, CHANNELS.chat.sendOnce, copy(6))).rejects.toThrow('Only he')
    expect(origins).toHaveLength(4)
    // Anything else they send is as it was.
    await invoke(from('server'), CHANNELS.chat.sendOnce, { ...copy(7), sendId: 'plain-00000007' })
    expect(origins).toHaveLength(5)
  })

  it('an agent, helper or routine is refused before the handler, whatever id it gives', async () => {
    expect(APP_ACTION_POLICY['chat.sendOnce']?.kind).toBe('no')
    const invoked: string[] = []
    const run = appActionTools({ invoker: { has: () => true, invoke: async (channel: string) => void invoked.push(channel) } } as never).find((tool) => tool?.spec.name === 'app_action')
    expect(String(await run?.run({ method: 'chat.sendOnce', args: [copy(8)] }, {} as never))).toMatch(/not for the agent/)
    expect(invoked).toEqual([])
  })
})

describe('what it changes', () => {
  const script = (): { text: string } => ({ text: 'Looked into it.' })
  async function world(answer: Parameters<typeof startFakeAi>[0]) {
    const own = new Store(':memory:')
    await own.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
    const fake = await startFakeAi(answer)
    const leases = new TurnLeases({ store: own, selfId: () => 'dev_a', resumeTurn: () => undefined, resumeJob: () => undefined })
    const rang: string[] = []
    const phones: Array<{ name: string; payload: unknown }> = []
    let missed: (after: number) => Promise<Array<{ chat: string; text: string }>> = async () => []
    const runner = new Runner({
      store: own, settings: settingsView({ ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: true, actsForMe: false }),
      secrets: secretsView('test-key'), tools: buildToolset({ store: own }), classifier: null, devices: { leases },
      providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
      emit: () => undefined, notify: () => undefined, notifyReply: (chat, body) => void rang.push(`${chat}: ${body}`), isFocused: () => false, timeZone: 'UTC',
    })
    const off = startReplyWake({ store: own as never, host: { emitToPhones: (name, payload) => void phones.push({ name, payload }), addRpc: (_name, handler) => void (missed = async (after) => ((await handler('dev_phone', [after])) as { replies: Array<{ chat: string; text: string }> }).replies) } })
    const once = makeSendOnce({ exists: async (id) => (await own.get('chat_item', id)) !== null, settleMs: 0 })
    const close = async (): Promise<void> => { off(); runner.dispose(); leases.stop(); own.close(); await fake.close() }
    return { own, runner, once, rang, phones, close, missed: (after: number) => missed(after) }
  }

  it('he is told the chat answered, on this computer and on his phone, once; the main chat has nothing', async () => {
    const x = await world(script)
    try {
      await x.once({ sendId: 'copy-11111111' }, () => x.runner.send('Look into this', [], 'pc123456'))
      await waitFor(async () => x.phones.length > 0 && !x.runner.state('pc123456').running)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const answer = (await x.own.list('chat_item')).find((row) => row.kind === 'agent')
      expect(x.rang).toEqual(['pc123456: Looked into it.'])
      expect(x.phones).toEqual([{ name: REPLY_WAKE_EVENT, payload: { id: answer?.id, chat: 'pc123456', text: 'Looked into it.', at: answer?.createdAt } }])
      expect((await x.own.list('chat_item')).filter((row) => !row.meta.includes('pc123456'))).toEqual([])
      // A phone whose channel was down just then hears it when it comes back, and not again after that.
      expect((await x.missed(0)).map((each) => [each.chat, each.text])).toEqual([['pc123456', 'Looked into it.']])
      expect(await x.missed(answer?.createdAt ?? 0)).toEqual([])
    } finally { await x.close() }
  })

  /** What the main chat was told, and what his phone was. */
  const told = async (x: Awaited<ReturnType<typeof world>>): Promise<{ main: number; phone: string[] }> => {
    await waitFor(() => !x.runner.state('pc123456').running)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const rows = await x.own.list('chat_item')
    return { main: rows.filter((row) => row.id.startsWith('project-end-')).length, phone: x.phones.map((each) => (each.payload as { chat: string }).chat).filter((chat) => chat !== 'main') }
  }
  const card = (own: Store, id: string) => own.upsert('chat_item', { id, kind: 'approval', text: 'Send the quote', meta: JSON.stringify({ chat: 'pc123456', details: 'R4 500' }) })
  const inside = (runner: Runner) => runner as unknown as { redeliver(chat: string, rows: unknown[]): void }

  it('his answer to a card that is not a copy\'s own is reported as before, though a copy went there in between', async () => {
    const x = await world(script)
    try {
      await card(x.own, 'card-old')
      await x.once({ sendId: 'copy-44444441' }, () => x.runner.send('Look into this', [], 'pc123456'))
      expect(await told(x)).toEqual({ main: 0, phone: ['pc123456'] })
      await x.runner.decide('card-old', 'approve')
      expect((await told(x)).main).toBe(1)
    } finally { await x.close() }
  })

  it('a copy that stopped on a card and went on after his answer tells his phone, not the main chat', async () => {
    let own: Store | null = null
    const x = await world((_body, index) => {
      if (index === 0) void card(own!, 'card-copy')
      return { text: index === 0 ? 'May I send it?' : 'Sent the quote.' }
    })
    own = x.own
    try {
      await x.once({ sendId: 'copy-44444442' }, () => x.runner.send('Send that quote', [], 'pc123456'))
      expect(await told(x)).toEqual({ main: 0, phone: [] })
      await x.runner.decide('card-copy', 'approve')
      expect(await told(x)).toEqual({ main: 0, phone: ['pc123456'] })
    } finally { await x.close() }
  })

  it('a copy that waited behind other work and got a turn of its own still tells his phone', async () => {
    const x = await world(script)
    try {
      await x.own.upsert('chat_item', { id: 'send-copy-44444443', kind: 'user', text: 'Look into this', meta: JSON.stringify({ chat: 'pc123456' }) })
      const row = await x.own.get('chat_item', 'send-copy-44444443')
      inside(x.runner).redeliver('pc123456', [row])
      expect(await told(x)).toEqual({ main: 0, phone: ['pc123456'] })
    } finally { await x.close() }
  })

  it('a task of the main agent that is answered together with a copy is still reported to it', async () => {
    const x = await world(script)
    try {
      await x.own.upsert('chat_item', { id: 'task-1', kind: 'user', text: 'Prepare the figures', meta: JSON.stringify({ chat: 'pc123456', sender: { from: 'main', name: 'Main', chat: 'main' } }) })
      await x.own.upsert('chat_item', { id: 'send-copy-44444444', kind: 'user', text: 'Look into this', meta: JSON.stringify({ chat: 'pc123456' }) })
      const rows = [await x.own.get('chat_item', 'task-1'), await x.own.get('chat_item', 'send-copy-44444444')]
      inside(x.runner).redeliver('pc123456', rows)
      expect(await told(x)).toEqual({ main: 1, phone: [] })
    } finally { await x.close() }
  })

  it('a turn cut off by a restart is reported unless every message since was a copy', async () => {
    for (const joined of [false, true]) {
      const x = await world(script)
      try {
        await x.own.upsert('chat_item', { id: 'send-copy-44444445', kind: 'user', text: 'Look into this', meta: JSON.stringify({ chat: 'pc123456' }) })
        if (joined) await x.own.upsert('chat_item', { id: 'task-2', kind: 'user', text: 'Prepare the figures', meta: JSON.stringify({ chat: 'pc123456', sender: { from: 'main', name: 'Main', chat: 'main' } }) })
        await x.own.upsert('turn_lease', { id: 'lease-1', kind: 'turn', chatId: 'pc123456', messageId: 'send-copy-44444445', brainId: 'dev_a', status: 'interrupted', attempt: 1, heartbeatAt: Date.now(), startedAt: Date.now(), prompt: 'Look into this' })
        await x.runner.resumeTurn('pc123456', 'lease-1', '[carry on]')
        expect(await told(x)).toEqual(joined ? { main: 1, phone: [] } : { main: 0, phone: ['pc123456'] })
      } finally { await x.close() }
    }
  })

  it('words of his that join a copy\'s turn make it one that is reported, and his phone is not told twice', async () => {
    let x: Awaited<ReturnType<typeof world>> | null = null
    x = await world((_body, index) => {
      if (index > 0) return { text: 'Both done.' }
      void x!.runner.send('And the price', [], 'pc123456')
      return { toolCalls: [{ name: 'now', input: {} }] }
    })
    try {
      await x.once({ sendId: 'copy-44444446' }, () => x!.runner.send('Look into this', [], 'pc123456'))
      expect(await told(x)).toEqual({ main: 1, phone: [] })
    } finally { await x.close() }
  })

  it('a copy whose turn broke off after some words still tells his phone', async () => {
    const x = await world((_body, index) => (index === 0 ? { text: 'I found the quote.', toolCalls: [{ name: 'now', input: {} }] } : { status: 400, text: 'bad request' }))
    try {
      await x.once({ sendId: 'copy-44444447' }, () => x.runner.send('Look into this', [], 'pc123456'))
      expect(await told(x)).toEqual({ main: 0, phone: ['pc123456'] })
    } finally { await x.close() }
  })

  it('leaves the same rows, transcript and lease as the same words typed there', async () => {
    const shape = async (sendId: string): Promise<unknown> => {
      const x = await world(script)
      try {
        await x.once({ sendId }, () => x.runner.send('Look into this', [], 'pc123456'))
        await waitFor(async () => (await x.own.list('turn_lease')).some((row) => row.chatId === 'pc123456' && row.status === 'done'))
        const rows = (await x.own.list('chat_item')).filter((row) => row.meta.includes('"chat":"pc123456"'))
        const turns = (await x.own.list('turn')).filter((row) => JSON.stringify(row).includes('Look into this') && !JSON.stringify(row).includes('From project'))
        return { rows: rows.map((row) => [row.kind, row.text, row.meta]), turns: turns.length, leases: (await x.own.list('turn_lease')).filter((row) => row.chatId === 'pc123456').map((row) => [row.kind, row.status, row.prompt]) }
      } finally { await x.close() }
    }
    expect(await shape('copy-22222222')).toEqual(await shape('typed-2222222'))
  })

  it('still stops at the chat\'s own approval card, exactly as typed words do', async () => {
    for (const sendId of ['copy-33333333', 'typed-3333333']) {
      const x = await world((_body, index) => (index === 0 ? { toolCalls: [{ name: 'request_approval', input: { summary: 'Send the quote', details: 'R4 500' } }] } : { text: 'Asked.' }))
      try {
        void x.once({ sendId }, () => x.runner.send('Send that quote', [], 'pc123456'))
        await waitFor(async () => x.runner.state('pc123456').waiting.length === 1)
        const card = (await x.own.list('chat_item')).find((row) => row.kind === 'approval')
        expect(card?.meta).toContain('pc123456')
        expect(card?.meta).not.toContain('"decision":"approve"')
      } finally { await x.close() }
    }
  })
})
