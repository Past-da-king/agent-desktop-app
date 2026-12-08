import type { ChatItem, ChatRunInfo } from '@agent/core'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { chatList, chatOf, chatStatus, chatTitleOf, itemsOfChat } from '../src/renderer/lib/chats'
import { Markdown } from '../src/renderer/ui/Markdown'

function row(id: string, kind: string, createdAt: number, meta: Record<string, unknown> = {}, text = id): ChatItem {
  return { id, createdAt, kind, text, meta: JSON.stringify(meta) }
}

const B = 'cbranchchat0001'
const O = 'cotherchat00001'

const items: ChatItem[] = [
  row('m1', 'user', 100, {}, 'Plan the Durban trip'),
  row('m2', 'agent', 200, {}, 'Here is a plan'),
  row('o1', 'user', 150, { chat: O }, 'Gift ideas for Nomsa'),
  row('o2', 'agent', 900, { chat: O }, 'Three ideas'),
  row('b1', 'user', 100, { chat: B, copiedFrom: 'm1' }, 'Plan the Durban trip'),
  row('b2', 'notice', 1000, { chat: B, branch: true, title: 'Branch: Plan the Durban trip' }, 'Branched from ...'),
  row('h1', 'activity', 1200, { chat: 'conlyasteprow01', helper: 'x' }, 'a lone helper step'),
  row('p1', 'branch', 50, { title: 'phone branch marker' }),
]

describe('several chats in the rail', () => {
  it('lists every chat newest first, with branch titles, and leaves rows that are not a chat out', () => {
    const list = chatList(items)
    expect(list.map((entry) => entry.id)).toEqual([B, O, 'main'])
    expect(list[0]).toMatchObject({ title: 'Branch: Plan the Durban trip', branch: true })
    expect(list[1]).toMatchObject({ title: 'Gift ideas for Nomsa', lastReplyAt: 900 })
  })

  it('always lists the chat on screen, even before its first message', () => {
    expect(chatList(items, 'cbrandnewchat01')[0]).toMatchObject({ id: 'cbrandnewchat01', title: 'New chat' })
  })

  it('says waiting before working before unread, and nothing for the open chat', () => {
    const entry = chatList(items).find((chat) => chat.id === O)!
    const run = (patch: Partial<ChatRunInfo>): ChatRunInfo => ({ chat: O, running: false, waiting: [], alongside: 0, ...patch })
    expect(chatStatus(entry, run({ running: true, waiting: ['q'] }), 0, false)).toBe('waiting')
    expect(chatStatus(entry, run({ running: true }), 0, false, 1)).toBe('waiting')
    expect(chatStatus(entry, run({ running: true }), 0, false)).toBe('working')
    // `alongside` is always 0 from a current brain; an older one's count no longer makes a chat look busy.
    expect(chatStatus(entry, run({ alongside: 1 }), 950, false)).toBe('idle')
    expect(chatStatus(entry, undefined, 500, false)).toBe('unread')
    expect(chatStatus(entry, undefined, 950, false)).toBe('idle')
    expect(chatStatus(entry, undefined, 500, true)).toBe('idle')
  })

  it('splits rows by chat and names a chat', () => {
    expect(itemsOfChat(items, O).map((item) => item.id)).toEqual(['o1', 'o2'])
    expect(chatOf(items[0]!)).toBe('main')
    expect(chatTitleOf(itemsOfChat(items, B))).toBe('Branch: Plan the Durban trip')
  })
})

describe('rows from the days of busy-message routing (before 8 Dec 2026)', () => {
  it('still list as an ordinary chat: an old side run is not a reply, a routed message is a message', () => {
    const old = [
      row('r1', 'user', 100, { chat: O, route: 'alongside', helper: 's1' }, 'Weather on Friday?'),
      row('s1', 'helper', 200, { chat: O, side: true, ask: 'r1', state: 'done', endedAt: 300 }, 'Weather on Friday?'),
      row('r2', 'user', 400, { chat: O, route: 'join', delivered: true }, 'Also the totals'),
    ]
    const entry = chatList(old).find((chat) => chat.id === O)
    expect(entry).toMatchObject({ title: 'Weather on Friday?', lastReplyAt: 0, at: 400 })
  })
})

describe('code in replies', () => {
  it('draws fenced code as a block with a copy button and keeps it exact', () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: 'Run this:\n\n```bash\nnpm run build\n  echo "done"\n```\n\nThen tell me.' }))
    expect(html).toContain('class="md-code"')
    expect(html).toContain('<span>bash</span>')
    expect(html).toContain('Copy code')
    expect(html).toContain('npm run build\n  echo &quot;done&quot;')
    expect(html).toContain('Then tell me.')
  })
})
