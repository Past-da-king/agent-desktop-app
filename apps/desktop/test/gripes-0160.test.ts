/** The weekly gripes of 3 Dec 2026: progress and stall flags, delta-only, settled cards, held questions, left behind, pauses. */
import type { ChatItem, DataChange, ProjectRow, Tool, ToolContext } from '@agent/core'
import { describe, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { Notifier, type NotifierDeps } from '../src/main/notify'
import { watchCards } from '../src/main/runtime/card-alerts'
import { heldAnswers } from '../src/main/runtime/held-answers'
import { holdNote, watchHolds } from '../src/main/runtime/holds'
import { leftBehindLine } from '../src/main/runtime/left-behind'
import { coreTools } from '../src/main/tools/core'
import { promptRuleTools } from '../src/main/tools/prompt-rules'
import { cardInfo, helperCards } from '../src/shared/helper-cards'
import { isNoiseReport } from '../src/shared/noise'
import { promptRuleLines } from '../src/shared/prompt-rules'

const MIN = 60_000
const NOW = 1_800_000_000_000

function row(id: string, kind: string, text: string, meta: Record<string, unknown>, ago: number): ChatItem {
  return { id, kind, text, meta: JSON.stringify(meta), createdAt: NOW - ago * MIN } as ChatItem
}
const helper = (state: string, startedAgo: number, extra: Record<string, unknown> = {}): ChatItem => row('h1', 'helper', 'Fix it', { id: 'h1', label: 'Fixer', state, startedAt: NOW - startedAgo * MIN, ...extra }, startedAgo)
const step = (id: string, ago: number, input: string, tool = 'shell_run'): ChatItem => row(id, 'activity', 'Ran a command', { helper: 'h1', tool, status: 'done', summary: 'Ran a command', run: { kind: 'shell', input, state: 'ok' } }, ago)
const cards = (items: ChatItem[], projects: ProjectRow[] = []) => helperCards(items, projects, { now: NOW, staleAfterMs: 30 * MIN })

describe('1. live progress and stall', () => {
  it('shows the last real action with its time', () => {
    const [card] = cards([helper('working', 8), step('a', 5, 'npx vitest run'), step('b', 2, 'git commit -m "Fix the totals"')])
    expect(card?.action).toEqual({ kind: 'commit', text: 'Commit: Fix the totals', at: NOW - 2 * MIN })
    expect(card?.stall).toBeNull()
  })

  it('flags 10 minutes of nothing, and tells a linked phone on the line', () => {
    const [card] = cards([helper('working', 40), step('a', 12, 'npx vitest run')])
    expect(card?.stall).toMatchObject({ kind: 'stalled', minutes: 12 })
    expect(cardInfo(card!).line).toContain('Stalled: nothing for 12 min')
  })

  it('flags a helper that never took a step, and one queued too long', () => {
    expect(cards([helper('working', 11)])[0]?.stall?.kind).toBe('never-started')
    expect(cards([helper('working', 11, { queued: true })])[0]?.stall?.kind).toBe('never-started')
    expect(cards([helper('working', 9)])[0]?.stall).toBeNull()
  })

  it('a project chat whose last message is still the brief shows as never started', () => {
    const project = { id: 'p1', name: 'Shop', chats: ['c1'], hidden: false, icon: { glyph: 'globe', color: 'iris' } } as unknown as ProjectRow
    const agentRow = row('pa-c1', 'helper', 'Do it', { id: 'pa-c1', label: 'Shop', state: 'done', projectChat: 'c1', startedAt: NOW - 15 * MIN }, 15)
    const brief = row('u1', 'user', 'Do it', { chat: 'c1' }, 15)
    const [card] = cards([agentRow, brief], [project])
    expect(card?.stall?.kind).toBe('never-started')
    expect(card?.line).toBe('The brief has had no answer')
    expect(cards([agentRow, brief, row('r1', 'agent', 'Done', { chat: 'c1' }, 14)], [project])[0]?.stall).toBeNull()
  })
})

describe('2. delta only', () => {
  it('holds back notes that say nothing happened', () => {
    for (const note of ['Nothing new to report.', 'Still queued, waiting for a free slot.', 'Sent back, working on it.', 'No changes since my last update.', 'Still working.']) expect(isNoiseReport(note), note).toBe(true)
  })
  it('lets outcomes, blockers and questions through', () => {
    for (const note of ['Deployed 7d04e31 to live; smoke passed.', 'Still working: blocked on the Vercel token.', 'Nothing new in the mailbox, which means the OTP failed.', 'Queued the job. Which repo should it use?', 'The report is ready.']) expect(isNoiseReport(note), note).toBe(false)
  })
})

describe('3. cards alert the computer he is on and leave once answered', () => {
  function notifier() {
    const shown: string[] = []
    const closed: string[] = []
    const deps: NotifierDeps = { supported: () => true, enabled: () => true, isFocused: () => false, focus: () => undefined, route: () => undefined, create: ({ body }) => ({ on: () => undefined, show: () => void shown.push(body), close: () => void closed.push(body) }) }
    return { notifier: new Notifier(deps), shown, closed }
  }
  it('alerts once for a card that arrives, and takes it away when it is decided elsewhere', () => {
    const { notifier: n, shown, closed } = notifier()
    let listener: (change: DataChange) => void = () => undefined
    watchCards({ store: { onChange: (l) => ((listener = l), () => undefined) }, alert: (id, title, body) => void n.needsYou(id, title, body), settle: (id) => n.settleCard(id), now: () => NOW })
    const card = row('card1', 'approval', 'Send the quote', { summary: 'Send the quote', decision: '' }, 1)
    listener({ entity: 'chat_item', row: card } as DataChange)
    listener({ entity: 'chat_item', row: card } as DataChange)
    n.needsYou('card1', 'Approve?', 'Send the quote')
    expect(shown).toEqual(['Send the quote'])
    listener({ entity: 'chat_item', row: { ...card, meta: JSON.stringify({ decision: 'approve' }) } } as DataChange)
    expect(closed).toEqual(['Send the quote'])
  })
})

describe('4. a question we can already answer is not put to him', () => {
  const ctx = (asked: string[]): ToolContext => ({ ask: async (q: string) => (asked.push(q), 'Yes'), profile: undefined }) as unknown as ToolContext
  const ask = (tools: Tool[]) => tools.find((tool) => tool.spec.name === 'ask_user')!

  it('returns what memory holds, then asks when the agent says why it does not answer', async () => {
    const store = new Store(':memory:')
    await store.upsert('memory', { kind: 'person', title: 'Neesha', body: 'Neesha email address: neesha@example.com', topics: 'creek, photos' })
    const asked: string[] = []
    const tool = ask(coreTools({ store }))
    const held = await tool.run({ question: "What is Neesha's email address?", options: ['Type it'] }, ctx(asked))
    expect(String(held)).toContain('neesha@example.com')
    expect(asked).toEqual([])
    await tool.run({ question: "What is Neesha's email address?", options: ['Type it'], checked: 'that one bounces' }, ctx(asked))
    expect(asked).toHaveLength(1)
  })

  it('finds a Vault login by name without its value, and never holds back a choice', async () => {
    const store = new Store(':memory:')
    const vault = { list: () => [{ name: 'Vercel dashboard', ref: 'vercel', username: 'me@example.com', hosts: ['vercel.com'] }] as never }
    expect((await heldAnswers('What is the Vercel password?', { store, vault }))[0]).toContain('{{vault:vercel}}')
    expect(await heldAnswers('Should I delete the Vercel login?', { store, vault })).toEqual([])
  })

  it('reads what he wrote in a past chat', async () => {
    const store = new Store(':memory:')
    await store.upsert('chat_item', { kind: 'user', text: 'The Transnet tender folder link is on SharePoint under Tenders', meta: '{}' })
    expect((await heldAnswers('Where is the Transnet tender folder?', { store, now: Date.now() + 10 * MIN }))[0]).toContain('SharePoint')
  })
})

describe('5. left behind', () => {
  it('names what was made and not removed', () => {
    const line = leftBehindLine(['git -C /repo worktree add -b x /home/a/wt origin/main', 'docker run -d --name pg postgres', 'mkdir -p /tmp/scratch1 && cd /tmp/scratch1', 'docker rm -f pg'])
    expect(line).toBe('Left behind (from its commands): worktree /home/a/wt, temp /tmp/scratch1.')
    expect(leftBehindLine(['git worktree add /home/a/wt', 'git worktree remove /home/a/wt'])).toBe('Left behind: nothing its commands show.')
    expect(leftBehindLine([])).toBe('')
  })
})

describe('6. a pause reaches every device', () => {
  it('a pause is a synced rule, told to running work on the device it arrives on, and lifted the same way', async () => {
    const a = new Store(':memory:')
    const b = new Store(':memory:')
    const told: string[] = []
    watchHolds({ store: b, helpers: () => ['h9'], steer: async (id, text) => void told.push(`${id} ${text}`), chats: () => ['c1'], deliver: async (text, chat) => void told.push(`${chat} ${text}`) })
    const tool = promptRuleTools(a)[0]!
    const ctx = { agentLabel: 'main', activity: async () => undefined } as unknown as ToolContext
    await tool.run({ action: 'pause', text: 'SEI', reason: 'focus on LondaCorp' }, ctx)
    const [rule] = await a.list('prompt_rule')
    await b.upsert('prompt_rule', rule!)
    expect(told).toHaveLength(2)
    expect(told[0]).toContain('PAUSED: SEI')
    expect(promptRuleLines(await b.list('prompt_rule')).join('\n')).toContain('PAUSED by Ayanda: SEI')
    await tool.run({ action: 'resume', text: 'sei' }, ctx)
    expect(holdNote((await a.list('prompt_rule'))[0]!)).toContain('lifted')
  })
})
