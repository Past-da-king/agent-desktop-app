/**
 * A notification is never the only copy of a message (7 Dec 2026).
 *
 * Ayanda got "The first Android test build is ready for you to try: LondaCorp Site Diary 1.3.8" as a phone
 * notification and it was nowhere in his chat: the note was sent with notify_user from a background run, and a
 * notification wrote no row at all. So the shade held the only copy of a message he then could not find.
 *
 * Now the words are an agent row in the main chat first (which replicates to every device), and a notification
 * rings after it. A note that rings on another device is written here before it is dispatched there.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, MAIN_CHAT, providerFor, type ChatItem, type JsonObject, type Tool, type ToolContext } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { withDeviceArg, type DeviceToolHub } from '../src/main/devices/device-tools'
import { NOTE_ROW_DEDUPE_MS, Runner, noteText } from '../src/main/runtime/runner'
import { secretsView, settingsView } from './support'

const READY = { hasKey: true, mode: 'api_key' as const, provider: 'openai' as const, model: 'fake-model', allowHttp: true, notifications: false }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function metaOf(item: ChatItem): Record<string, unknown> {
  return JSON.parse(item.meta) as Record<string, unknown>
}

async function runnerOn(notifications = false): Promise<{ store: Store; runner: Runner; fake: FakeAi; notified: string[] }> {
  const store = new Store(':memory:')
  const fake = await startFakeAi(() => ({ text: 'Done.' }))
  const notified: string[] = []
  const runner = new Runner({
    store,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY, notifications }),
    secrets: secretsView('test-key'),
    tools: [],
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: () => undefined,
    notify: (title, body) => notified.push(`${title}|${body}`),
    isFocused: () => false,
    timeZone: 'UTC',
  })
  cleanups.push(async () => {
    runner.dispose()
    await sleep(100)
    store.close()
    await fake.close()
  })
  return { store, runner, fake, notified }
}

describe('notify_user leaves a message in the chat', () => {
  it('writes the same words as an agent row in the main chat, then rings', async () => {
    const { store, runner, notified } = await runnerOn(true)
    const controller = new AbortController()
    const ctx = runner.deviceContext(MAIN_CHAT, controller.signal)
    await ctx.notify('Build ready', 'The first Android test build is ready for you to try: LondaCorp Site Diary 1.3.8.')
    const row = await waitFor(async () => (await store.list('chat_item')).find((item) => item.text.includes('LondaCorp Site Diary 1.3.8')))
    expect(row).toBeDefined()
    expect((row as ChatItem).kind).toBe('agent')
    expect((row as ChatItem).text).toBe('Build ready\n\nThe first Android test build is ready for you to try: LondaCorp Site Diary 1.3.8.')
    // Visible: the phone folds only rows marked background.
    expect(metaOf(row as ChatItem)['visibility']).toBe('foreground')
    expect(notified).toEqual(['Build ready|The first Android test build is ready for you to try: LondaCorp Site Diary 1.3.8.'])
  })

  it('does not write a second row for words the chat already has', async () => {
    const { store, runner } = await runnerOn()
    const controller = new AbortController()
    const ctx = runner.deviceContext(MAIN_CHAT, controller.signal)
    await store.upsert('chat_item', { kind: 'agent', text: 'Two invoices went out.', meta: JSON.stringify({ chat: MAIN_CHAT, visibility: 'foreground' }) })
    await ctx.notify('Two invoices went out.', '')
    const rows = (await store.list('chat_item')).filter((item) => item.text === 'Two invoices went out.')
    expect(rows).toHaveLength(1)
  })

  it('writes a row even when notifications are switched off: the chat is the record', async () => {
    const { store, runner, notified } = await runnerOn()
    const controller = new AbortController()
    await runner.deviceContext(MAIN_CHAT, controller.signal).notify('Quiet note', 'Saved the file.')
    const row = await waitFor(async () => (await store.list('chat_item')).find((item) => item.text.includes('Saved the file.')))
    expect(row).toBeDefined()
    // Settings has notifications off here, so nothing rang; the message is still in the chat.
    expect(notified).toEqual([])
  })

  it('the note carries the row for the notification to open', async () => {
    const { store, runner } = await runnerOn()
    const controller = new AbortController()
    await runner.deviceContext(MAIN_CHAT, controller.signal).notify('Title', 'Body')
    const row = await waitFor(async () => (await store.list('chat_item')).find((item) => item.kind === 'agent' && item.text === 'Title\n\nBody'))
    expect(metaOf(row as ChatItem)['notify']).toBe(true)
    expect(metaOf(row as ChatItem)['chat']).toBeUndefined()
  })
})

describe('a note that rings on another device is written here first', () => {
  it('records the row before the phone is told to show it', async () => {
    const recorded: Array<[string, string]> = []
    const calls: string[] = []
    const hub = {
      originWith: async () => 'dev_phone',
      call: async (_target: string, name: string) => {
        calls.push(name)
        return { state: 'done', device: 'Ayanda\'s A35', text: 'shown' }
      },
      list: async () => [],
    } as unknown as DeviceToolHub
    const local = { spec: { name: 'notify_user', description: 'n', schema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title', 'body'], additionalProperties: false } }, run: async () => { throw new Error('ran here instead of on the phone') } } as unknown as Tool
    const [tool] = withDeviceArg([local], () => hub)
    const ctx = {
      agentLabel: 'main',
      chat: MAIN_CHAT,
      recordNote: async (title: string, body: string) => {
        recorded.push([title, body])
        expect(calls).toEqual([])
      },
    } as unknown as ToolContext
    const out = await (tool as Tool).run({ title: 'Site Diary 1.3.8', body: 'The first Android test build is ready.' } as JsonObject, ctx)
    expect(recorded).toEqual([['Site Diary 1.3.8', 'The first Android test build is ready.']])
    expect(calls).toEqual(['notify_user'])
    expect(out).toBe('On Ayanda\'s A35: shown')
  })
})

describe('the note as one message', () => {
  it('joins the title and the body, and never doubles the same words', () => {
    expect(noteText('Title', 'Body')).toBe('Title\n\nBody')
    expect(noteText('Title', '')).toBe('Title')
    expect(noteText('', 'Body')).toBe('Body')
    expect(noteText('Same', 'Same')).toBe('Same')
    expect(noteText('  ', '  ')).toBe('')
    expect(NOTE_ROW_DEDUPE_MS).toBeGreaterThan(0)
  })
})
