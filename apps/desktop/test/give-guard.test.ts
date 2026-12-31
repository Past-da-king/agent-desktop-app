/** Only he can give a message to a helper, reply to one or set the default: his window and his devices, never an agent or another server. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { AccountService } from '../src/main/account'
import { Store } from '../src/main/db'
import { registerIpc, type IpcDeps, type IpcMainLike } from '../src/main/ipc'
import { Secrets } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { AGENT_EVENT } from '../src/main/tools/app-actions'
import { CHANNELS } from '../src/shared/channels'

let dir = ''
let store: Store
let dispose: () => void
let calls: string[]
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'give-guard-'))
  store = new Store(join(dir, 'agent.db'))
  const settings = new SettingsStore(join(dir, 'settings.json'), { hostname: () => 'test-machine' })
  const secrets = new Secrets(join(dir, 'secrets'), { isEncryptionAvailable: () => true, encryptString: (plain) => Buffer.from(plain, 'utf8'), decryptString: (bytes) => bytes.toString('utf8') })
  calls = []
  handlers.clear()
  const ipcMain: IpcMainLike = { handle: (channel, listener) => void handlers.set(channel, listener) }
  const note = (name: string) => async () => {
    calls.push(name)
    return { accepted: true }
  }
  dispose = registerIpc({
    store,
    settings,
    secrets,
    account: new AccountService(store, settings, secrets, { autoStart: false }),
    ipcMain,
    windows: { minimize: () => undefined, toggleMaximize: () => undefined, close: () => undefined, isMaximized: () => false },
    helpers: { his: { choices: note('choices'), give: note('give'), reply: note('reply'), setDefault: note('setDefault') } },
  } as unknown as IpcDeps)
})

afterEach(() => {
  dispose()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const from = (kind: string): unknown => ({ sender: null, wire: { deviceId: 'dev_x', origin: { deviceId: 'dev_x', name: 'X', kind, platform: 'linux', screenWidth: 0, canOpenLinks: false, canReceiveFiles: false } } })
const call = async (event: unknown, channel: string, arg: unknown): Promise<unknown> => handlers.get(channel)?.(event, arg)
const ACTS: Array<[string, string, unknown]> = [
  ['give', CHANNELS.helpers.give, { giveId: 'give-00000001', sentAt: 1, source: 'm1', account: 'a1', model: 'alpha' }],
  ['reply', CHANNELS.helpers.reply, { replyId: 'reply-00000001', sentAt: 1, helper: 'give-00000001', text: 'more' }],
  ['setDefault', CHANNELS.helpers.setDefault, { account: 'a1', model: 'alpha' }],
]

it.each(ACTS)('%s: his window, phone, tablet and computer', async (name, channel, arg) => {
  for (const event of [{}, from('phone'), from('tablet'), from('desktop')]) await call(event, channel, arg)
  expect(calls).toEqual([name, name, name, name])
})

it.each(ACTS)('%s: an agent and another server are refused, and nothing runs', async (_name, channel, arg) => {
  await expect(call(AGENT_EVENT, channel, arg)).rejects.toThrow('Only he')
  await expect(call(from('server'), channel, arg)).rejects.toThrow('Only he')
  expect(calls).toEqual([])
})
