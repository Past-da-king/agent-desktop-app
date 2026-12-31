/**
 * The main chat is him and his main agent (8 Dec 2026, Ayanda). Drawn there: his messages, the main agent's replies to
 * him, the cards that need him and the files sent to him. Project agents work in the background, finish the task the
 * main agent gave them (an automatic "is it done?" check, bounded), report to the main agent once, and never ring him
 * themselves. A reply to him that another device wrote rings this computer too, once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_SETTINGS, MAIN_CHAT, providerFor, schema, type ChatItem, type DataChange, type Tool } from '@agent/core'

import { encodeStamp } from '../../../packages/core/src/index'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { ringsHim } from '../src/main/devices/device-tools'
import { buildSystemPrompt } from '../src/main/runtime/prompt'
import { isReplyToHim, watchReplies } from '../src/main/runtime/reply-alerts'
import { Runner } from '../src/main/runtime/runner'
import { TASK_CHECK_MAX, TASK_CHECK_NAME, isTaskCheck, taskCheckDue, type TaskCheckRow } from '../src/main/runtime/task-check'
import { buildToolset } from '../src/main/runtime/toolset'
import { inheritsTurnAudience, turnAudienceMeta } from '../src/shared/sender'
import { splitThreadRows } from '../src/renderer/lib/chat-rows'
import { secretsView, settingsView } from './support'

const READY = { hasKey: true, mode: 'api_key' as const, provider: 'openai' as const, model: 'fake-model', allowHttp: true }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

let clock = 1_000
function row(id: string, kind: string, text: string, meta: Record<string, unknown> = {}): ChatItem {
  clock += 10
  return { id, kind, text, meta: JSON.stringify(meta), createdAt: clock, updatedAt: clock } as ChatItem
}

function metaOf(item: { meta: string }): Record<string, unknown> {
  return JSON.parse(item.meta) as Record<string, unknown>
}

interface Rig {
  store: Store
  runner: Runner
  fake: FakeAi
  rang: Array<{ title: string; body: string }>
  replies: Array<{ chat: string; body: string }>
}

async function rig(script: Parameters<typeof startFakeAi>[0], tools: (store: Store) => Tool[] = () => [], onFinished?: (store: Store) => void): Promise<Rig> {
  const store = new Store(':memory:')
  const fake = await startFakeAi(script)
  const rang: Rig['rang'] = []
  const replies: Rig['replies'] = []
  const runner = new Runner({
    store,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY, notifications: true }),
    secrets: secretsView('test-key'),
    tools: tools(store),
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: (event) => {
      if (event.type === 'run_finished') onFinished?.(store)
    },
    notify: (title, body) => void rang.push({ title, body }),
    notifyReply: (chat, body) => void replies.push({ chat, body }),
    isFocused: () => false,
    timeZone: 'UTC',
    classifier: null,
  })
  cleanups.push(async () => {
    runner.dispose()
    await sleep(100)
    store.close()
    await fake.close()
  })
  return { store, runner, fake, rang, replies }
}

/** Did the model just get a tool's result back (the last message of the request is one)? */
function afterTool(body: unknown): boolean {
  const messages = (body as { messages?: Array<{ role?: string }> }).messages ?? []
  return messages.at(-1)?.role === 'tool'
}

const lookup: Tool = { spec: { name: 'lookup', description: 'Looks something up.', schema: schema([], {}) }, run: async () => 'found it' }

async function idle(runner: Runner, ...chats: string[]): Promise<void> {
  // Settled twice in a row: a turn's end can start the next one (a check, a forward).
  for (let quiet = 0; quiet < 3; ) {
    await sleep(60)
    quiet = chats.some((chat) => runner.state(chat).running) ? 0 : quiet + 1
  }
}

describe('who a main-chat row is for', () => {
  it('only replies and steps take their turn\'s audience; a card, a divider, a report or a file sent to him never do', () => {
    expect(inheritsTurnAudience('agent', {})).toBe(true)
    expect(inheritsTurnAudience('activity', { tool: 'shell_run' })).toBe(true)
    expect(inheritsTurnAudience('activity', { tool: 'send_file' })).toBe(false)
    expect(inheritsTurnAudience('question', {})).toBe(false)
    expect(inheritsTurnAudience('approval', {})).toBe(false)
    expect(inheritsTurnAudience('notice', { divider: true })).toBe(false)
    expect(inheritsTurnAudience('report', {})).toBe(false)
    // A row that says where it belongs is not second-guessed.
    expect(inheritsTurnAudience('agent', { visibility: 'foreground' })).toBe(false)
    expect(inheritsTurnAudience('agent', { userFacing: true })).toBe(false)
  })

  it('the writer flags only main-chat rows of a turn that answers another agent, never a file sent to him', () => {
    expect(turnAudienceMeta(MAIN_CHAT, 'background')).toEqual({ visibility: 'background' })
    expect(turnAudienceMeta(MAIN_CHAT, 'background', 'send_file')).toEqual({})
    expect(turnAudienceMeta(MAIN_CHAT, 'foreground')).toEqual({})
    expect(turnAudienceMeta(MAIN_CHAT, undefined)).toEqual({})
    expect(turnAudienceMeta('pc123', 'background')).toEqual({})
  })

  it('draws his messages, replies to him, cards, files and dividers; the app\'s notes, a background turn\'s steps and helper lines stay out', () => {
    const all = [
      row('u', 'user', 'Ship the fix'),
      row('a', 'agent', 'Shipping it.'),
      row('div', 'notice', 'New chat', { divider: true }),
      row('sys', 'user', 'The phone answered: done.', { via: { from: 'system', name: 'Linked device', chat: 'main' } }),
      row('step', 'activity', 'Looked it up', { tool: 'lookup', status: 'done' }),
      row('file', 'activity', 'Sent report.pdf', { tool: 'send_file', status: 'done' }),
      row('ask', 'question', 'Install it now?', { options: ['Yes', 'No'] }),
      row('noise', 'agent', 'Noted, the phone is done.'),
      row('helper-line', 'notice', 'Looked at the picture with Gemini for this turn.', { visibility: 'background' }),
      row('u2', 'user', 'Anything new?'),
      row('step2', 'activity', 'Checked', { tool: 'lookup', status: 'done' }),
      row('a2', 'agent', 'The fix is live.'),
    ]
    const split = splitThreadRows(all, MAIN_CHAT)
    expect(split.foreground.map((each) => each.id)).toEqual(['u', 'a', 'div', 'file', 'ask', 'u2', 'step2', 'a2'])
    expect(split.background.map((each) => each.id)).toEqual(['sys', 'step', 'noise', 'helper-line'])
  })

  it('the runner writes background on the steps of a turn that answers another agent, and nothing on his own turn\'s', async () => {
    const { store, runner } = await rig((body) => {
      if (!afterTool(body)) return { toolCalls: [{ name: 'lookup', input: {} }] }
      return { text: JSON.stringify(body).includes('What is new') ? 'Here is what is new.' : 'QUIET' }
    }, () => [lookup])
    await runner.deliver('[Helper #h1 "Build" finished] The build is ready.')
    await idle(runner, MAIN_CHAT)
    const first = (await store.list('chat_item')).filter((each) => each.kind === 'activity')
    expect(first.length).toBeGreaterThan(0)
    expect(first.every((each) => metaOf(each)['visibility'] === 'background')).toBe(true)
    await runner.send('What is new?')
    await idle(runner, MAIN_CHAT)
    const all = await store.list('chat_item')
    const later = all.filter((each) => each.kind === 'activity' && !first.some((old) => old.id === each.id))
    expect(later.length).toBeGreaterThan(0)
    expect(later.every((each) => metaOf(each)['visibility'] === undefined)).toBe(true)
    const drawn = splitThreadRows(all, MAIN_CHAT).foreground
    expect(drawn.map((each) => each.text)).toContain('Here is what is new.')
    expect(all.map((each) => each.text)).not.toContain('QUIET')
    expect(drawn.some((each) => first.some((old) => old.id === each.id))).toBe(false)
  })
})

describe('a background turn\'s final words reach him (8 Dec 2026)', () => {
  it('the final reply to a helper\'s result is shown and rings once; the words before it stay background', async () => {
    const { store, runner, replies } = await rig((body) => {
      if (!afterTool(body)) return { text: 'Checking the result.', toolCalls: [{ name: 'lookup', input: {} }] }
      return { text: 'The release went live at 15:30.' }
    }, () => [lookup])
    await runner.deliver('[Helper #h1 "Release" finished] Deployed 3efa13f5b, healthy.')
    await idle(runner, MAIN_CHAT)
    const all = await store.list('chat_item')
    const final = all.find((each) => each.text === 'The release went live at 15:30.')
    expect(final).toBeDefined()
    expect(metaOf(final!)['visibility']).toBe('foreground')
    expect(metaOf(final!)['userFacing']).toBe(true)
    expect(isReplyToHim(final!)).toBe(true)
    const drawn = splitThreadRows(all, MAIN_CHAT).foreground.map((each) => each.text)
    expect(drawn).toContain('The release went live at 15:30.')
    expect(drawn).not.toContain('Checking the result.')
    expect(drawn.some((text) => text.includes('[Helper #'))).toBe(false)
    expect(replies).toEqual([{ chat: MAIN_CHAT, body: 'The release went live at 15:30.' }])
  })

  it('makes a routine result visible before announcing that the turn finished', async () => {
    let rowsAtFinish: Promise<ChatItem[]> | undefined
    const { runner } = await rig(
      () => ({ text: 'The new build is ready.' }),
      undefined,
      (store) => { rowsAtFinish = store.list('chat_item') },
    )
    await runner.deliver('A routine finished and the new build is ready.', MAIN_CHAT, undefined, 'background')
    await idle(runner, MAIN_CHAT)
    const rows = await rowsAtFinish
    expect(rows).toBeDefined()
    expect(splitThreadRows(rows!, MAIN_CHAT).foreground.map((row) => row.text)).toEqual(['The new build is ready.'])
  })

  it('keeps a completed background reply when a person message joins the running chat', async () => {
    const { runner, store } = await rig((body) => ({
      text: JSON.stringify(body).includes('Unrelated question') ? 'Here is the other answer.' : 'The new build is ready.',
    }))
    const upsert = store.upsert.bind(store)
    let queued = false
    vi.spyOn(store, 'upsert').mockImplementation(async (entity, value) => {
      const row = await upsert(entity, value)
      if (!queued && entity === 'chat_item' && 'text' in value && value.text === 'The new build is ready.') {
        queued = true
        await runner.send('Unrelated question')
      }
      return row
    })
    await runner.deliver('A routine finished.', MAIN_CHAT, undefined, 'background')
    await idle(runner, MAIN_CHAT)
    const replies = splitThreadRows(await store.list('chat_item'), MAIN_CHAT).foreground
      .filter((row) => row.kind === 'agent').map((row) => row.text)
    expect(replies).toEqual(['The new build is ready.', 'Here is the other answer.'])
  })

  it('does not promote background draft text when a foreground input joins between API tool steps', async () => {
    let entered = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { runner, store } = await rig((_body, index) => index === 0
      ? { text: 'Internal draft', toolCalls: [{ name: 'hold', input: {} }] }
      : { text: '' }, () => [{
        spec: { name: 'hold', description: 'Wait.', schema: schema([], {}) },
        run: async () => { entered = true; await gate; return 'Done' },
      }])
    await runner.deliver('Background input', MAIN_CHAT, undefined, 'background')
    await waitFor(() => entered)
    await runner.send('A foreground input')
    release()
    await idle(runner, MAIN_CHAT)
    const rows = splitThreadRows(await store.list('chat_item'), MAIN_CHAT)
    expect(rows.foreground.map((row) => row.text)).not.toContain('Internal draft')
    expect(rows.background.map((row) => row.text)).toContain('Internal draft')
  })

  it('QUIET writes nothing and rings nothing', async () => {
    const { store, runner, replies } = await rig(() => ({ text: 'Quiet.' }))
    await runner.deliver('[Helper #h2 "Inbox" finished] Nothing new.')
    await idle(runner, MAIN_CHAT)
    const agentRows = (await store.list('chat_item')).filter((each) => each.kind === 'agent')
    expect(agentRows).toEqual([])
    expect(replies).toEqual([])
  })

  it('after message_user the background final words stay background, so he is told once', async () => {
    const { store, runner, replies } = await rig((body) => {
      if (!afterTool(body)) return { toolCalls: [{ name: 'message_user', input: { text: 'The email went to Londa at 15:07.' } }] }
      return { text: 'Told him about the email.' }
    })
    await runner.deliver('[Helper #h3 "Email" finished] Sent at 15:07.')
    await idle(runner, MAIN_CHAT)
    const all = await store.list('chat_item')
    const drawn = splitThreadRows(all, MAIN_CHAT).foreground.map((each) => each.text)
    expect(drawn).toContain('The email went to Londa at 15:07.')
    expect(drawn).not.toContain('Told him about the email.')
    expect(replies).toEqual([{ chat: MAIN_CHAT, body: 'The email went to Londa at 15:07.' }])
  })

  it('knows QUIET only as the whole reply', async () => {
    const { isQuietReply } = await import('../src/main/runtime/runner')
    for (const text of ['QUIET', 'quiet', '[QUIET]', '(quiet)', 'Quiet.', ' QUIET \n']) expect(isQuietReply(text)).toBe(true)
    for (const text of ['Quiet day, nothing sent.', 'QUIET: the build failed', '']) expect(isQuietReply(text)).toBe(false)
    // 9 Dec 2026: the agent still wrote "Nothing new for you." and each one rang him.
    for (const text of ['Nothing new for you.', 'Nothing for you here.', 'Nothing new.', 'Nothing else for you right now.', 'Nothing needs you.']) expect(isQuietReply(text)).toBe(true)
    for (const text of ['Nothing new for you, but the build failed at 3.', 'Nothing new for you on the posters. Ben replied though.', 'Nothing for you? Check the PDF.']) expect(isQuietReply(text)).toBe(false)
  })
})

describe('the end-of-turn task check', () => {
  const main = (text: string): TaskCheckRow => ({ kind: 'user', text, meta: JSON.stringify({ via: { from: 'main', name: 'Agent', chat: 'main' } }) })
  const check = (): TaskCheckRow => ({ kind: 'user', text: 'Is the task done?', meta: JSON.stringify({ via: { from: 'system', name: TASK_CHECK_NAME, chat: '' } }) })
  const his = (text: string): TaskCheckRow => ({ kind: 'user', text, meta: '{}' })
  const helper = (): TaskCheckRow => ({ kind: 'user', text: '[Helper #h1 "Scan" finished] ok', meta: JSON.stringify({ visibility: 'background' }) })

  it('is due when the main agent\'s task ends unreported, up to the limit, and never after his own message', () => {
    expect(isTaskCheck(check())).toBe(true)
    expect(isTaskCheck(main('Build it'))).toBe(false)
    expect(taskCheckDue([main('Build it')], { state: 'finished', reported: false })).toBe(true)
    expect(taskCheckDue([helper(), main('Build it')], { state: 'finished', reported: false })).toBe(true)
    expect(taskCheckDue([check(), main('Build it')], { state: 'finished', reported: false })).toBe(TASK_CHECK_MAX > 1)
    expect(taskCheckDue(Array.from({ length: TASK_CHECK_MAX }, check).concat([main('Build it')]), { state: 'finished', reported: false })).toBe(false)
    // A new task from the main agent starts the count again.
    expect(taskCheckDue([main('Now the footer'), check(), check(), main('Build it')], { state: 'finished', reported: false })).toBe(true)
    expect(taskCheckDue([main('Build it')], { state: 'finished', reported: true })).toBe(false)
    for (const state of ['stopped', 'failed', 'waiting', 'blocked'] as const) expect(taskCheckDue([main('Build it')], { state, reported: false })).toBe(false)
    expect(taskCheckDue([his('Fix the header'), main('Build it')], { state: 'finished', reported: false })).toBe(false)
    expect(taskCheckDue([], { state: 'finished', reported: false })).toBe(false)
  })

  it('a project agent that ends without reporting is asked at most twice, then its words go to the main agent once', async () => {
    const { store, runner, replies } = await rig(() => ({ text: 'Still working on the page.' }))
    await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc1'] })
    await runner.receive('pc1', 'Build the landing page', { from: 'main', name: 'Agent', chat: 'main' })
    await waitFor(async () => (await store.list('chat_item')).some((each) => each.text.startsWith('[From project Example')), 8_000)
    await idle(runner, 'pc1', MAIN_CHAT)
    const all = await store.list('chat_item')
    const checks = all.filter((each) => metaOf(each)['chat'] === 'pc1' && isTaskCheck(each))
    expect(checks).toHaveLength(TASK_CHECK_MAX)
    expect(checks.every((each) => metaOf(each)['visibility'] === 'background')).toBe(true)
    expect(all.filter((each) => each.text.startsWith('[From project Example'))).toHaveLength(1)
    // Its turns answered the main agent and the app, never him: nothing rang for them.
    expect(replies.filter((each) => each.chat === 'pc1')).toEqual([])
  })

  it('a project agent that reports with message_main gets no check, and its last words are not sent again', async () => {
    let runner!: Runner
    const messageMain: Tool = {
      spec: { name: 'message_main', description: 'Report to the main agent.', schema: schema(['message'], { message: { type: 'string' } }) },
      run: async (input) => {
        await runner.receive(MAIN_CHAT, String(input['message']), { from: 'project', name: 'Example', chat: 'pc1' })
        return 'Sent to the main agent.'
      },
    }
    const built = await rig((body) => {
      const text = JSON.stringify(body)
      if (!text.includes('THIS PROJECT')) return { text: 'Good.' }
      return afterTool(body) ? { text: 'All done here.' } : { toolCalls: [{ name: 'message_main', input: { message: 'The page is live.' } }] }
    }, () => [messageMain])
    runner = built.runner
    const { store } = built
    await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc1'] })
    await runner.receive('pc1', 'Build the landing page', { from: 'main', name: 'Agent', chat: 'main' })
    await waitFor(async () => (await store.list('chat_item')).some((each) => each.text === 'The page is live.'), 8_000)
    await idle(runner, 'pc1', MAIN_CHAT)
    const all = await store.list('chat_item')
    expect(all.filter((each) => isTaskCheck(each))).toEqual([])
    expect(all.some((each) => each.text.startsWith('[From project Example') && each.text.includes('All done here.'))).toBe(false)
    const report = all.find((each) => each.text === 'The page is live.')!
    expect(metaOf(report)['visibility']).toBe('background')
  })

  it('his own message in a project chat gets its reply announced, and no check', async () => {
    const { store, runner, replies } = await rig(() => ({ text: 'Header fixed.' }))
    await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc1'] })
    await runner.send('Fix the header', [], 'pc1')
    await idle(runner, 'pc1', MAIN_CHAT)
    expect(replies.some((each) => each.chat === 'pc1' && each.body.includes('Header fixed.'))).toBe(true)
    expect((await store.list('chat_item')).some((each) => isTaskCheck(each))).toBe(false)
  })
})

describe('only the main agent rings him', () => {
  it('a helper or a project chat may not ring him; the main agent and a routine may', () => {
    expect(ringsHim({ owner: 'main', chat: MAIN_CHAT })).toBe(true)
    expect(ringsHim({})).toBe(true)
    expect(ringsHim({ owner: 'routine' })).toBe(true)
    expect(ringsHim({ owner: 'helper:abc', chat: MAIN_CHAT })).toBe(false)
    expect(ringsHim({ owner: 'chat:pc1', chat: 'pc1' })).toBe(false)
  })

  it('a project agent\'s notify_user goes to the main agent as background, and nothing rings', async () => {
    const { store, runner, rang } = await rig((body) => {
      const text = JSON.stringify(body)
      if (!text.includes('THIS PROJECT')) return { text: 'Noted.' }
      return afterTool(body) ? { text: 'Told them.' } : { toolCalls: [{ name: 'notify_user', input: { title: 'Page live', body: 'The landing page is up.' } }] }
    }, (store) => buildToolset({ store }))
    await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc1'] })
    await runner.send('Publish the page', [], 'pc1')
    await waitFor(async () => (await store.list('chat_item')).some((each) => each.text.includes('The landing page is up.') && metaOf(each)['chat'] === undefined), 8_000)
    await idle(runner, 'pc1', MAIN_CHAT)
    expect(rang).toEqual([])
    const all = await store.list('chat_item')
    const note = all.find((each) => each.kind === 'user' && each.text.includes('The landing page is up.'))!
    expect(metaOf(note)['visibility']).toBe('background')
    expect((metaOf(note)['via'] as Record<string, unknown>)['from']).toBe('project')
    expect(all.some((each) => each.kind === 'agent' && metaOf(each)['notify'] === true)).toBe(false)
  })
})

describe('the prompts', () => {
  const base = {
    settings: { ...DEFAULT_SETTINGS, grantedFolders: [] },
    now: new Date('2026-12-08T10:00:00Z'),
    platform: 'linux',
    memories: [],
    goals: [],
    tasks: [],
    latestUserText: 'Hi',
  }

  it('a project agent finishes its task in the background and reports once; the main agent tells him only what matters', () => {
    const project = buildSystemPrompt({ ...base, role: 'main', project: { id: 'p1', name: 'Example', description: '', path: '', profile: 'General' } })
    expect(project).toContain('finish the task the main agent gave you')
    expect(project).toContain('Do not message the user directly')
    expect(project).toContain('report to the main agent ONCE with message_main')
    expect(project).not.toContain('BACKGROUND WORK')
    const main = buildSystemPrompt({ ...base, role: 'main', projectNames: ['Example'] })
    expect(main).toContain('BACKGROUND WORK')
    expect(main).toContain('Your FINAL reply to such a message is shown to the user')
    expect(main).toContain('make your final reply exactly QUIET')
    expect(main).toContain('When the user asks what is happening')
    expect(main).not.toContain('YOUR TASK')
  })
})

describe('a reply another device wrote rings here', () => {
  function fakeStore(): { onChange(listener: (change: DataChange) => void): () => void; emit(change: DataChange): void } {
    const listeners = new Set<(change: DataChange) => void>()
    return {
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      emit: (change) => {
        for (const listener of listeners) listener(change)
      },
    }
  }
  const reply = (id: string, text: string, meta: Record<string, unknown>, createdAt = Date.now()): ChatItem => ({ id, kind: 'agent', text, meta: JSON.stringify(meta), createdAt, updatedAt: createdAt }) as ChatItem

  it('knows a reply to him from a reply to another agent by the writer\'s flag alone', () => {
    expect(isReplyToHim(reply('a', 'Done.', { visibility: 'foreground', replyTo: 'u1' }))).toBe(true)
    expect(isReplyToHim(reply('b', 'Done.', { visibility: 'background' }))).toBe(false)
    expect(isReplyToHim(reply('c', 'Done.', { userFacing: true, visibility: 'foreground' }))).toBe(true)
    expect(isReplyToHim(reply('d', 'Done.', {}))).toBe(false)
    expect(isReplyToHim(reply('e', 'Done.', { visibility: 'foreground', chat: 'pc1' }))).toBe(false)
    expect(isReplyToHim(reply('f', '   ', { visibility: 'foreground' }))).toBe(false)
  })

  it('rings once, with the newest reply of the turn, only for another device\'s fresh rows written for him', async () => {
    const store = fakeStore()
    const alerts: Array<{ chat: string; body: string; rowId: string }> = []
    const stop = watchReplies({ store, alert: (chat, body, rowId) => void alerts.push({ chat, body, rowId }), settleMs: 40 })
    cleanups.push(stop)
    // This computer's own reply: the runner announces those itself.
    store.emit({ entity: 'chat_item', row: reply('own', 'Mine.', { visibility: 'foreground' }) })
    // A reply to a project agent, and an old one from a first sync.
    store.emit({ entity: 'chat_item', row: reply('bg', 'Noted.', { visibility: 'background' }), remote: true })
    store.emit({ entity: 'chat_item', row: reply('old', 'Last week.', { visibility: 'foreground' }, Date.now() - 24 * 3_600_000), remote: true })
    await sleep(120)
    expect(alerts).toEqual([])
    // Two replies of one turn, then the same row synced again.
    store.emit({ entity: 'chat_item', row: reply('r1', 'Looking now.', { visibility: 'foreground' }), remote: true })
    store.emit({ entity: 'chat_item', reset: true, batch: [{ entity: 'chat_item', row: reply('r2', 'The fix is live.', { visibility: 'foreground' }), remote: true }] })
    await sleep(120)
    expect(alerts).toEqual([{ chat: MAIN_CHAT, body: 'The fix is live.', rowId: 'r2' }])
    store.emit({ entity: 'chat_item', row: reply('r2', 'The fix is live.', { visibility: 'foreground' }), remote: true })
    await sleep(120)
    expect(alerts).toHaveLength(1)
  })

  it('the store marks a row another device wrote as remote, and its own writes not', async () => {
    const store = new Store(':memory:')
    cleanups.push(() => store.close())
    const seen: DataChange[] = []
    store.onChange((change) => void seen.push(change))
    await store.upsert('chat_item', { kind: 'agent', text: 'Mine.', meta: '{}' })
    await store.applyRemote([
      { entity: 'chat_item', id: 'srv-1', deleted: false, stamp: encodeStamp({ millis: Date.now(), counter: 0, device: 'server-node' }), payload: { kind: 'agent', text: 'From the server.', meta: '{"visibility":"foreground"}', createdAt: Date.now() } },
    ])
    const own = seen.find((change) => (change.row as ChatItem | undefined)?.text === 'Mine.')
    const remote = seen.find((change) => (change.row as ChatItem | undefined)?.text === 'From the server.')
    expect(own?.remote).toBeUndefined()
    expect(remote?.remote).toBe(true)
  })
})
