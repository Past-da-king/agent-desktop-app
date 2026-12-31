/**
 * Send to another chat (31 Dec 2026): his own message, word for word and with its files, to a chat he clicks. What may
 * be sent, where to, once only, and that no agent can do it for him.
 */
import type { Attachment, ChatItem, ChatSendOnceInput, ProjectRow } from '@agent/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sent: ChatSendOnceInput[] = []
let projects: ProjectRow[] = []
let sendOnce: (input: ChatSendOnceInput) => Promise<{ accepted: boolean; stale?: boolean; duplicate?: boolean }>
const upserts: unknown[] = []

vi.mock('../src/renderer/bridge', () => ({
  agent: {
    data: {
      get: async (_entity: string, id: string) => projects.find((project) => project.id === id) ?? null,
      upsert: async (_entity: string, row: unknown) => void upserts.push(row),
    },
    chat: { sendOnce: (input: ChatSendOnceInput) => sendOnce(input) },
  },
}))

import { isCopyRow, sendRowId } from '../src/main/runtime/send-once'
import { APP_ACTION_POLICY } from '../src/main/tools/app-actions'
import { buttonRow, directTarget, isSendable, payloadOf, rememberTarget, sendTargets, type SendTarget } from '../src/renderer/lib/send-to'
import { CHAT_GONE, SEND_TO_KEY, readSendTo, useSendTo } from '../src/renderer/state/useSendTo'

const file: Attachment = { path: '/data/plan.pdf', name: 'plan.pdf', mime: 'application/pdf', size: 2048 }

function row(id: string, kind: ChatItem['kind'], text = id, meta: Record<string, unknown> = {}, createdAt = 1): ChatItem {
  return { id, kind, text, createdAt, meta: JSON.stringify(meta) } as ChatItem
}

function project(id: string, name: string, chats: string[], hidden = false): ProjectRow {
  return { id, name, chats, hidden, description: '', icon: { glyph: 'folder', color: 'iris' }, path: '', profile: '', createdAt: 1 } as ProjectRow
}

const random = project('p-random', 'RANDOM', ['pc1', 'pc2'])
const acme = project('p-acme', 'Acme', ['pc3'])
const to = (list: SendTarget[], name: string): SendTarget => list.find((target) => target.name === name) as SendTarget

beforeEach(() => {
  sent.length = 0
  upserts.length = 0
  projects = [random, acme]
  sendOnce = async (input) => {
    sent.push(input)
    return { accepted: true }
  }
  useSendTo.setState({ copies: [], recent: [] })
})

describe('what may be sent on', () => {
  it('only his own words, never a row an agent, a call or the app wrote', () => {
    expect(isSendable(row('a', 'user', 'mine'))).toBe(true)
    expect(isSendable(row('b', 'agent', 'a reply'))).toBe(false)
    expect(isSendable(row('c', 'user', 'done', { via: { from: 'helper', name: 'Builder', chat: 'main' } }))).toBe(false)
    expect(isSendable(row('d', 'user', '[From project Acme] done'))).toBe(false)
    expect(isSendable(row('e', 'user', 'handed over', { live: { spoken: 'x', session: 's' } }))).toBe(false)
  })

  it('carries the exact words and every file, and a recording keeps its length', () => {
    const text = '  Two  spaces,\n\nand @a line.  '
    expect(payloadOf(row('a', 'user', text, { attachments: [file] }))).toEqual({ text, attachments: [file] })
    const wav = { path: '/data/take.wav', name: 'take.wav', mime: 'audio/wav', durationMs: 4200 }
    expect(payloadOf(row('v', 'user', 'what he said', { attachments: [wav], voice: { file: wav.path } }))).toEqual({ text: 'what he said', attachments: [wav] })
  })

  it('waits for a voice message to be written down, and has nothing to send for an empty row', () => {
    expect(payloadOf(row('v', 'user', 'half of', { dictation: { id: 't', pending: true } }))).toBeNull()
    expect(payloadOf(row('n', 'user', '   '))).toBeNull()
    expect(payloadOf(row('u', 'user', '[voice note, not transcribed]'))).toBeNull()
  })
})

describe('where to', () => {
  it('lists the last used first, then the main chat, then projects; never a hidden one, the archive or this very chat', () => {
    const all = [random, acme, project('p-hid', 'Hidden', ['pc9'], true), project('earlier-chats', 'Earlier chats', ['c1'])]
    expect(sendTargets(all, 'Hina', 'main', []).map((each) => each.name)).toEqual(['RANDOM', 'Acme'])
    expect(sendTargets(all, 'Hina', 'pc3', []).map((each) => each.name)).toEqual(['Hina', 'RANDOM'])
    expect(sendTargets(all, 'Hina', 'main', ['p-acme:pc3']).map((each) => each.name)).toEqual(['Acme', 'RANDOM'])
  })

  it('goes to the newest chat of a project, or the one he picked there last', () => {
    expect(to(sendTargets([random], 'Hina', 'main', []), 'RANDOM')).toMatchObject({ chat: 'pc2', others: ['pc1'] })
    const older = { ...to(sendTargets([random], 'Hina', 'main', []), 'RANDOM'), chat: 'pc1' }
    expect(to(sendTargets([random], 'Hina', 'main', rememberTarget(older, [])), 'RANDOM').chat).toBe('pc1')
  })

  it('offers the last used in one click, the chat from Settings before it, and nothing until there is one', () => {
    const list = sendTargets([random, acme], 'Hina', 'main', ['p-random:pc2'])
    expect(directTarget(list, [], 'last')).toBeNull()
    expect(directTarget(list, ['p-random:pc2'], 'last')?.name).toBe('RANDOM')
    expect(directTarget(list, ['p-random:pc2'], 'p-acme')?.name).toBe('Acme')
    // The picked project has gone: back to the last one used.
    expect(directTarget(list, ['p-random:pc2'], 'p-gone')?.name).toBe('RANDOM')
  })

  it('puts the button under his newest message once it is answered, whatever the answer says', () => {
    const rows = [row('1', 'user'), row('2', 'agent'), row('3', 'user'), row('4', 'activity')]
    expect(buttonRow(rows, false)).toBeNull()
    expect(buttonRow([...rows, row('5', 'agent', 'no')], false)).toBe('3')
    expect(buttonRow([...rows, row('5', 'agent')], true)).toBeNull()
  })
})

describe('sending', () => {
  const message = row('m1', 'user', 'Look into this', { attachments: [file] })
  const target = (): SendTarget => to(sendTargets(projects, 'Hina', 'main', []), 'RANDOM')

  it('sends his words and files to that chat with an id of its own, and says so', async () => {
    await useSendTo.getState().send(message, target())
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ text: 'Look into this', chat: 'pc2', attachments: [file] })
    expect(sent[0]?.sendId).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect(isCopyRow(sendRowId(sent[0]?.sendId ?? ''))).toBe(true)
    expect(useSendTo.getState().copies[0]).toMatchObject({ source: 'm1', chat: 'pc2', name: 'RANDOM', state: 'sent' })
    expect(useSendTo.getState().recent).toEqual(['p-random:pc2'])
  })

  it('sends once on a double click', async () => {
    await Promise.all([useSendTo.getState().send(message, target()), useSendTo.getState().send(message, target())])
    await useSendTo.getState().send(message, target())
    expect(sent).toHaveLength(1)
    expect(useSendTo.getState().copies).toHaveLength(1)
  })

  it('tries again with the same id, so one that did land is never sent twice', async () => {
    sendOnce = async (input) => {
      sent.push(input)
      throw new Error('Lost the connection to your computer.')
    }
    await useSendTo.getState().send(message, target())
    const failed = useSendTo.getState().copies[0]
    expect(failed).toMatchObject({ state: 'failed', why: 'Lost the connection to your computer.' })
    sendOnce = async (input) => {
      sent.push(input)
      return { accepted: true, duplicate: true }
    }
    await useSendTo.getState().retry(message, failed?.id ?? '')
    expect(sent.map((each) => each.sendId)).toEqual([failed?.id, failed?.id])
    expect(useSendTo.getState().copies[0]?.state).toBe('sent')
  })

  it('says again at once when the brain held an old frame back', async () => {
    sendOnce = async (input) => {
      sent.push(input)
      return input.fresh === true ? { accepted: true } : { accepted: false, stale: true }
    }
    await useSendTo.getState().send(message, target())
    expect(sent.map((each) => each.fresh === true)).toEqual([false, true])
    expect(useSendTo.getState().copies[0]?.state).toBe('sent')
  })

  it('does not send to a chat that has been deleted, and still sends to one hidden since', async () => {
    const picked = target()
    projects = [acme]
    await useSendTo.getState().send(message, picked)
    expect(sent).toHaveLength(0)
    expect(useSendTo.getState().copies[0]).toMatchObject({ state: 'failed', why: CHAT_GONE })
    projects = [{ ...random, hidden: true }]
    await useSendTo.getState().send(message, picked)
    expect(sent).toHaveLength(1)
  })

  it('makes the first chat of a project that has none', async () => {
    projects = [project('p-new', 'Fresh', [])]
    const picked = to(sendTargets(projects, 'Hina', 'main', []), 'Fresh')
    expect(picked).toMatchObject({ fresh: true })
    await useSendTo.getState().send(message, picked)
    expect(upserts).toEqual([{ id: 'p-new', chats: [picked.chat] }])
    expect(sent[0]?.chat).toBe(picked.chat)
  })

  it('sends a second message to that same first chat while the list has not caught up', async () => {
    projects = [project('p-new', 'Fresh', [])]
    const first = to(sendTargets(projects, 'Hina', 'main', []), 'Fresh')
    const second = to(sendTargets(projects, 'Hina', 'main', []), 'Fresh')
    expect(second?.chat).not.toBe(first?.chat)
    await useSendTo.getState().send(message, first)
    await useSendTo.getState().send(row('m9', 'user', 'And this one'), second)
    expect(sent.map((each) => each.chat)).toEqual([first?.chat, first?.chat])
  })

  it('sent again from the menu after it seemed to fail, it keeps its id, so one that did land is not doubled', async () => {
    sendOnce = async (input) => {
      sent.push(input)
      throw new Error('Lost the connection to your computer.')
    }
    await useSendTo.getState().send(message, target())
    await useSendTo.getState().send(message, target())
    expect(sent).toHaveLength(2)
    expect(sent[1]?.sendId).toBe(sent[0]?.sendId)
    expect(useSendTo.getState().copies).toHaveLength(1)
  })
})

describe('kept on this computer', () => {
  it('reads back what it wrote, ignores junk, and never keeps his words', () => {
    const copy = { id: 'abcdefgh', source: 'm1', chat: 'pc2', project: 'p-random', name: 'RANDOM', at: 1000, state: 'waiting', why: '' }
    const store = (value: string): Pick<Storage, 'getItem'> => ({ getItem: (key) => (key === SEND_TO_KEY ? value : null) })
    expect(readSendTo(store(JSON.stringify({ copies: [copy, 3, {}], recent: ['', 7] })), 2000)).toEqual({ copies: [copy], recent: [''] })
    // Long after he clicked it is not sent by itself: he is asked.
    expect(readSendTo(store(JSON.stringify({ copies: [copy] })), 1000 + 3_600_000).copies[0]).toMatchObject({ state: 'failed' })
    expect(readSendTo(store('{nope'), 0)).toEqual({ copies: [], recent: [] })
  })
})

describe('left waiting when the window closed', () => {
  const message = row('m1', 'user', 'Compare three plans')

  it('goes out when he is soon back, and not by itself hours later', async () => {
    const left = (at: number) => ({ id: 'copy-waiting1', source: 'm1', chat: 'pc2', project: 'p-random', name: 'RANDOM', at, state: 'waiting' as const, why: '' })
    useSendTo.setState({ copies: [left(Date.now() - 3 * 3_600_000)] })
    await useSendTo.getState().retry(message, 'copy-waiting1')
    expect(sent).toHaveLength(0)
    expect(useSendTo.getState().copies[0]).toMatchObject({ state: 'failed', why: 'The app closed before it went.' })
    useSendTo.setState({ copies: [left(Date.now() - 60_000)] })
    await useSendTo.getState().retry(message, 'copy-waiting1')
    expect(sent.map((each) => each.sendId)).toEqual(['copy-waiting1'])
  })
})

describe('only he sends', () => {
  it('no agent tool can use it', () => {
    expect(APP_ACTION_POLICY['chat.sendOnce']?.kind).toBe('no')
  })
})
