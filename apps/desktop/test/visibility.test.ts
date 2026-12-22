/**
 * Background agent messages (5 Dec 2026). Ayanda's chat showed the messages his main agent gets from its own project
 * chats, helpers, routines and desks as rows of their own: 1,355 of 22,911 visible rows in the real main chat, 26.6%
 * of a busy day. They are background now: kept in the chat, given to the model whole, synced as they always were, and
 * not drawn in the conversation unless he asks.
 *
 * Who sent a row decides, never what its text says: a message that happens to begin "From the routine list I pulled
 * earlier" is his agent talking to him and stays visible. The flag is written where the row is written (meta.visibility)
 * and, for rows written before it existed, the anchored envelope or the sender in the meta decides.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, MAIN_CHAT, providerFor, type ChatItem, type ChatVisibility, type Tool } from '@agent/core'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { HelperManager } from '../src/main/runtime/helpers'
import { Runner } from '../src/main/runtime/runner'
import { isBackgroundRow, rowVisibility } from '../src/shared/sender'
import { backgroundLineAfter, backgroundLineLabel, backgroundRowsOf, splitThreadRows, threadRowsOf } from '../src/renderer/lib/chat-rows'
import { secretsView, settingsView } from './support'

const READY = { hasKey: true, mode: 'api_key' as const, provider: 'openai' as const, model: 'fake-model', allowHttp: true, notifications: false }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

let clock = 1_000
/** A stored row as the store and the renderer see it. */
function row(id: string, kind: string, text: string, meta: Record<string, unknown> = {}): ChatItem {
  clock += 10
  return { id, kind, text, meta: JSON.stringify(meta), createdAt: clock, updatedAt: clock }
}

function metaOf(item: ChatItem): Record<string, unknown> {
  return JSON.parse(item.meta) as Record<string, unknown>
}

async function runnerOn(script: Parameters<typeof startFakeAi>[0] = () => ({ text: 'Done.' }), tools: Tool[] = []): Promise<{ store: Store; runner: Runner; fake: FakeAi }> {
  const store = new Store(':memory:')
  const fake = await startFakeAi(script)
  const runner = new Runner({
    store,
    settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
    secrets: secretsView('test-key'),
    tools,
    providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
    emit: () => undefined,
    notify: () => undefined,
    isFocused: () => false,
    timeZone: 'UTC',
  })
  cleanups.push(async () => {
    runner.dispose()
    // A disposed runner still settles its turn's tail; closing the store under it only throws noise.
    await sleep(100)
    store.close()
    await fake.close()
  })
  return { store, runner, fake }
}

describe('the flag is written where the row is written', () => {
  it('a project chat writing to the main thread is stored as background', async () => {
    const { store, runner } = await runnerOn()
    await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
    await runner.send('Build it', [], 'pc123456')
    const forwarded = await waitFor(async () =>
      (await store.list('chat_item')).find((item) => item.text.startsWith('[From project Example, chat Build it (pc123456), finished] Done.')),
    )
    expect(forwarded).toBeDefined()
    expect(metaOf(forwarded as ChatItem)['visibility']).toBe('background')
    // Still the same text, whole: the model reads exactly what it read before.
    expect((forwarded as ChatItem).text).toContain('Done.')
  })

  it('a helper result is marked background by the helper that reports it', async () => {
    const store = new Store(':memory:')
    const fake = await startFakeAi(() => ({ text: 'The answer is 42.\n\nOutcome: complete\nProof: https://example.com/answer' }))
    const notes: Array<{ note: string; chat: string; visibility?: ChatVisibility }> = []
    const manager = new HelperManager({
      store,
      settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
      secrets: secretsView('test-key'),
      providerFactory: () => providerFor({ provider: 'openai', key: 'test-key', baseUrl: fake.url, allowHttp: true }),
      workerTools: [],
      deliver: (note, chat, visibility) => {
        notes.push({ note, chat: chat ?? MAIN_CHAT, visibility })
      },
      platform: 'linux',
      timeZone: 'UTC',
    })
    // The in-memory store is left open on purpose: the manager's tail never asks it anything else once shutdown, and a
    // handle closed under a still-settling run only throws noise into the next test.
    cleanups.push(async () => {
      await manager.stopAll()
      await sleep(50)
      manager.shutdown()
      await fake.close()
    })
    await manager.delegate([{ label: 'Answer', brief: 'Work out the answer.' }])
    await waitFor(() => notes.length > 0, 8_000)
    expect(notes[0]?.note).toContain('finished]')
    expect(notes[0]?.visibility).toBe('background')
  })

  it('a message he typed is foreground and carries no flag at all', async () => {
    const { store, runner } = await runnerOn()
    await runner.send('What is on today?', [], MAIN_CHAT)
    const mine = await waitFor(async () => (await store.list('chat_item')).find((item) => item.kind === 'user' && item.text === 'What is on today?'))
    expect(mine).toBeDefined()
    expect(metaOf(mine as ChatItem)['visibility']).toBeUndefined()
    expect(rowVisibility(mine as ChatItem)).toBe('foreground')
  })

  it('a background row still reaches the model with its whole text', async () => {
    const { store, runner } = await runnerOn()
    const note = '[Helper #abc "Audit" finished]\nThe evidence went to 539B and the log is clean.'
    await runner.deliver(note)
    const stored = await waitFor(async () => (await store.list('chat_item')).find((item) => item.kind === 'user' && item.text === note))
    expect(stored).toBeDefined()
    expect(metaOf(stored as ChatItem)['visibility']).toBe('background')
    // The transcript is what the model reads, and it holds the row's text in full, behind the same sender label it
    // always got: nothing about the flag changes what the agent sees.
    await waitFor(async () => (await store.list('turn')).some((turn) => turn.json.includes('The evidence went to 539B and the log is clean.')))
    const turns = await store.list('turn')
    expect(turns.some((turn) => turn.json.includes('[From the helper Audit]'))).toBe(true)
  })

  it('the main agent hears a background row and answers it from context', async () => {
    const store = new Store(':memory:')
    const asked: string[] = []
    const fake = await startFakeAi((body) => {
      asked.push(JSON.stringify(body))
      return { text: 'Noted: the evidence went to 539B and the log is clean.' }
    })
    const runner = new Runner({
      store,
      settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
      secrets: secretsView('test-key'),
      tools: [],
      providerFactory: (_current, key) => providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true }),
      emit: () => undefined,
      notify: () => undefined,
      isFocused: () => false,
      timeZone: 'UTC',
    })
    cleanups.push(async () => {
      runner.dispose()
      await sleep(100)
      store.close()
      await fake.close()
    })
    await runner.deliver('[Helper #abc "Audit" finished]\nThe evidence went to 539B and the log is clean.')
    // The model was asked with the row in front of it, in full, and its answer lands in the chat as a normal reply.
    await waitFor(() => asked.some((body) => body.includes('The evidence went to 539B and the log is clean.')))
    const reply = await waitFor(async () => (await store.list('chat_item')).find((item) => item.kind === 'agent' && item.text.includes('539B')))
    expect(reply).toBeDefined()
    // The final answer to another agent's report is what he is told (8 Dec 2026): shown and flagged as written for him.
    const shown = await waitFor(async () => (await store.list('chat_item')).find((item) => item.id === (reply as ChatItem).id && metaOf(item)['surfaced'] === true))
    expect(metaOf(shown as ChatItem)['visibility']).toBe('foreground')
    expect(rowVisibility(shown as ChatItem)).toBe('foreground')
  })
})

describe('a row with no flag: the sender decides, never the prose', () => {
  it('plain text from nobody in particular is foreground', () => {
    expect(rowVisibility(row('a', 'user', 'Hello there'))).toBe('foreground')
    expect(isBackgroundRow(row('a', 'user', 'Hello there'))).toBe(false)
  })

  it('an anchored envelope written before the flag existed is background', () => {
    expect(isBackgroundRow(row('b', 'user', '[From project Example, chat Build it (pc1), finished] Done.'))).toBe(true)
    expect(isBackgroundRow(row('c', 'user', '[Helper #abc "Audit" finished (after 1 push)]\nAll good.'))).toBe(true)
    expect(isBackgroundRow(row('d', 'user', '[Helpers finished: all 2 you started together have ended.]'))).toBe(true)
  })

  it('a message that merely begins "From the routine list" stays visible', () => {
    // Measured on the real store: an agent reply that happens to begin this way is the agent talking to him, not a
    // routine's envelope. Only the anchored envelopes and the sender decide, so the words alone change nothing.
    expect(isBackgroundRow(row('e', 'agent', 'From the routine list I pulled earlier, three of them are still open.'))).toBe(false)
    expect(isBackgroundRow(row('e2', 'user', 'From the routine list I pulled earlier, three of them are still open.'))).toBe(false)
  })

  it('the sender in the meta decides for a row whose text is not an envelope', () => {
    // The app telling the agent something is background too (8 Dec 2026): only his own words are his conversation.
    for (const from of ['project', 'helper', 'routine', 'desk', 'worker', 'main', 'system'] as const) {
      expect(isBackgroundRow(row('f', 'user', 'Nothing special here.', { via: { from, name: 'x', chat: 'main' } }))).toBe(true)
    }
    for (const from of ['call', 'device'] as const) {
      expect(isBackgroundRow(row('g', 'user', 'Nothing special here.', { via: { from, name: 'x', chat: 'main' } }))).toBe(false)
    }
    // An older build's flat meta.from reads the same way.
    expect(isBackgroundRow(row('h', 'user', 'Nothing special here.', { from: 'helper' }))).toBe(true)
    expect(isBackgroundRow(row('i', 'user', 'Nothing special here.', { from: 'call' }))).toBe(false)
  })

  it('a stored flag wins over the text, both ways', () => {
    expect(isBackgroundRow(row('j', 'user', '[Helper #abc "Audit" finished]\nAll good.', { visibility: 'foreground' }))).toBe(false)
    expect(isBackgroundRow(row('k', 'user', 'A quiet note.', { visibility: 'background' }))).toBe(true)
  })
})

describe('the conversation the chat draws', () => {
  const all: ChatItem[] = [
    row('u1', 'user', 'What did the helper say?'),
    row('h1', 'user', '[Helper #abc "Audit" finished]\nThe evidence went to 539B.', { visibility: 'background' }),
    row('a1', 'agent', 'The evidence went to 539B.', { userFacing: true, visibility: 'foreground' }),
    row('p1', 'user', '[From project Example, chat Build it (pc1), finished] Done.', { visibility: 'background' }),
    row('s1', 'activity', 'shell_run', { helper: 'h1', status: 'done' }),
    row('u2', 'user', 'Thanks.'),
  ]

  it('leaves background rows out and keeps his own and the agent\'s', () => {
    expect(threadRowsOf(all, MAIN_CHAT).map((item) => item.id)).toEqual(['u1', 'a1', 'u2'])
  })

  it('picks the background rows out, oldest first, for the one quiet line', () => {
    expect(backgroundRowsOf(all, MAIN_CHAT).map((item) => item.id)).toEqual(['h1', 'p1'])
  })

  it('still leaves helper steps out of both (they live in the side panel)', () => {
    expect(threadRowsOf(all, MAIN_CHAT).some((item) => item.id === 's1')).toBe(false)
    expect(backgroundRowsOf(all, MAIN_CHAT).some((item) => item.id === 's1')).toBe(false)
  })

  it('the one pass the chat view makes agrees with the two pickers', () => {
    // The view takes both lists from one pass over the rows (the real main chat holds 152,000); they must not drift.
    const split = splitThreadRows(all, MAIN_CHAT)
    expect(split.foreground.map((item) => item.id)).toEqual(threadRowsOf(all, MAIN_CHAT).map((item) => item.id))
    expect(split.background.map((item) => item.id)).toEqual(backgroundRowsOf(all, MAIN_CHAT).map((item) => item.id))
    expect(splitThreadRows(all, 'another-chat')).toEqual({ foreground: [], background: [] })
  })

  it('puts the quiet line where the rows were left out, and words it plainly', () => {
    const drawn = threadRowsOf(all, MAIN_CHAT)
    const background = backgroundRowsOf(all, MAIN_CHAT)
    // After the last drawn message that came before the newest background row ('p1'): that is 'a1'.
    expect(backgroundLineAfter(drawn, background)).toBe('a1')
    expect(backgroundLineAfter(drawn, [])).toBeNull()
    expect(backgroundLineAfter([], background)).toBeNull()
    expect(backgroundLineLabel(1)).toBe('1 background update')
    expect(backgroundLineLabel(6)).toBe('6 background updates')
  })
})


describe('main-chat turn audience', () => {
  it('hides legacy replies to other agents and the steps of that turn, keeps explicit messages, then restores his turn', () => {
    const all = [
      row('u', 'user', 'Ship the fix'),
      row('a', 'agent', 'I will ship it.'),
      row('p', 'user', '[From project Example, chat Build (pc1)] One deployer.', { visibility: 'background' }),
      row('tool', 'activity', 'Checked helpers', { tool: 'helpers_status', status: 'done' }),
      row('noise', 'agent', 'Correct, one deployer only.'),
      row('important', 'agent', 'The fix is ready to install.', { userFacing: true }),
      row('still-noise', 'agent', 'Standing by.'),
      row('empty', 'agent', '  \n  ', { userFacing: true }),
      row('u2', 'user', 'What changed?'),
      row('answer', 'agent', 'Only this main conversation.'),
    ]
    // The main agent's steps while it answered the project are that turn's too (8 Dec 2026): out of his conversation.
    expect(threadRowsOf(all, MAIN_CHAT).map(x => x.id)).toEqual(['u', 'a', 'important', 'u2', 'answer'])
    expect(backgroundRowsOf(all, MAIN_CHAT).map(x => x.id)).toEqual(['p', 'tool', 'noise', 'still-noise'])
    const project = all.map(x => ({ ...x, meta: JSON.stringify({ ...metaOf(x), chat: 'project' }) }))
    expect(threadRowsOf(project, 'project').some(x => x.id === 'noise')).toBe(true)
  })

  it('a reply after an agent note joins a running session is background too', () => {
    const all = [row('u', 'user', 'Status?'), row('p', 'user', 'Internal note', { visibility: 'background', route: 'join' }), row('a', 'agent', 'Your release is ready.')]
    expect(threadRowsOf(all, MAIN_CHAT).map(x => x.id)).toEqual(['u'])
  })

  it('stores the response origin, shows a background turn\'s final reply as written for him, and foregrounds his next answer', async () => {
    const { store, runner } = await runnerOn()
    await runner.deliver('[Helper #test "Build" finished] Ready.')
    await waitFor(() => !runner.state(MAIN_CHAT).running)
    const reply = (await store.list('chat_item')).find(x => x.kind === 'agent')!
    expect(metaOf(reply)['visibility']).toBe('foreground')
    expect(metaOf(reply)['surfaced']).toBe(true)
    expect(typeof metaOf(reply)['replyTo']).toBe('string')
    await runner.send('What is ready?')
    await waitFor(() => !runner.state(MAIN_CHAT).running)
    const replies = (await store.list('chat_item')).filter(x => x.kind === 'agent')
    expect(metaOf(replies.at(-1)!)['visibility']).toBe('foreground')
  })
})


it('message_user explicitly addresses the person during a background turn without exposing its final plumbing reply', async () => {
  const { store, runner } = await runnerOn((_body, n) => n === 0 ? { toolCalls: [{ name: 'message_user', input: { text: 'Your installer is ready.' } }] } : { text: 'Correct, one deployer only.' })
  await runner.deliver('[Helper #test "Build" finished] Ready.')
  await waitFor(() => !runner.state(MAIN_CHAT).running)
  const rows = await store.list('chat_item')
  const addressed = rows.find(x => x.text === 'Your installer is ready.')!
  expect(metaOf(addressed)['userFacing']).toBe(true)
  expect(metaOf(addressed)['visibility']).toBe('foreground')
  const drawn = threadRowsOf(rows, MAIN_CHAT)
  expect(drawn.some(x => x.id === addressed.id)).toBe(true)
  expect(drawn.some(x => x.text === 'Correct, one deployer only.')).toBe(false)
  // The step itself belongs to the background turn: written background where it is written (8 Dec 2026).
  expect(drawn.some(x => x.kind === 'activity')).toBe(false)
  expect(rows.filter(x => x.kind === 'activity').every(x => metaOf(x)['visibility'] === 'background')).toBe(true)
})


it('a background message delivered with an in-flight tool result: the next reply is background, and QUIET leaves nothing', async () => {
  let entered = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const tool: Tool = { spec: { name: 'hold', description: 'Hold the tool result', schema: { type: 'object', properties: {} } }, run: async () => { entered = true; await gate; return 'Done' } }
  const { store, runner } = await runnerOn((_body, n) => n === 0 ? { toolCalls: [{ name: 'hold', input: {} }] } : n === 1 ? { text: 'Correct, one deployer only.', toolCalls: [{ name: 'hold', input: {} }] } : { text: 'QUIET' }, [tool])
  const sent = runner.send('Ship it')
  await waitFor(() => entered)
  await runner.deliver('[Helper #test "Build" finished] One deployer.')
  release()
  await sent
  await waitFor(() => !runner.state(MAIN_CHAT).running)
  const rows = await store.list('chat_item')
  const reply = rows.find(x => x.kind === 'agent')!
  expect(metaOf(reply)['visibility']).toBe('background')
  expect(threadRowsOf(rows, MAIN_CHAT).some(x => x.id === reply.id)).toBe(false)
  expect(rows.some(x => x.text === 'QUIET')).toBe(false)
})
