/**
 * Several chats at once, and messages sent while a chat is busy, on the real Runner, the real HelperManager,
 * the real Store and a real local fake AI server (no mocked fetch).
 */
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_SETTINGS,
  MAIN_CHAT,
  providerFor,
  type ChatEvent,
  type ChatItem,
  type JsonObject,
  type Settings,
  type Tool,
} from '@agent/core'

import { startFakeAi, type FakeAi, type FakeReply } from '../../../packages/core/test/fake-ai'
import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import type { CliHost, CliTurnRequest } from '../src/main/runtime/cli-host'
import { HelperManager } from '../src/main/runtime/helpers'
import { Runner, type RunnerDeps } from '../src/main/runtime/runner'
import { buildToolset, buildWorkerToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

const OTHER = 'cotherchat0001'

let store: Store | null = null
let fake: FakeAi | null = null
const runners: Runner[] = []
const managers: HelperManager[] = []
let gates: Array<() => void> = []

afterEach(async () => {
  for (const release of gates.splice(0)) release()
  for (const runner of runners.splice(0)) runner.dispose()
  for (const manager of managers.splice(0)) await manager.stopAll()
  await sleep(30)
  store?.close()
  store = null
  await fake?.close()
  fake = null
})

const READY: Partial<Settings> = {
  hasKey: true,
  mode: 'api_key',
  provider: 'openai',
  model: 'fake-model',
  allowHttp: true,
  notifications: false,
}

/** A tool that holds the run until the test lets it go (or the run is stopped). */
const gateTool: Tool = {
  spec: { name: 'gate', description: 'Waits.', schema: { type: 'object', properties: {} } },
  run: (_input, ctx) =>
    new Promise<string>((resolve) => {
      const release = (): void => resolve('gate opened')
      gates.push(release)
      ctx.signal.addEventListener('abort', release, { once: true })
    }),
}

function messagesOf(body: JsonObject): Array<{ role: string; text: string }> {
  const list = Array.isArray(body['messages']) ? body['messages'] : []
  return list.map((raw) => {
    const message = raw as { role?: unknown; content?: unknown }
    const content = message.content
    const text = typeof content === 'string' ? content : JSON.stringify(content ?? '')
    return { role: String(message.role ?? ''), text }
  })
}

/**
 * The fake AI: a main turn whose last message asks for SLOW calls the gate tool; a tool result gets "Finished the slow
 * part." (or, with a message sent while it worked riding after it, "Done: <last words>"); anything else gets
 * "Done: <last words>".
 */
function script() {
  return (body: JsonObject): FakeReply => {
    const messages = messagesOf(body)
    const last = messages[messages.length - 1]
    if (last !== undefined && last.role === 'tool') return { text: 'Finished the slow part.' }
    if (last !== undefined && last.text.includes('DELEGATE')) {
      return { toolCalls: [{ name: 'delegate', input: { tasks: [{ label: 'Lookup', brief: 'HELPER BRIEF find the price' }] } }] }
    }
    if (last !== undefined && last.text.includes('HELPER BRIEF')) return { text: 'The price is R 42.\n\nOutcome: complete\nProof: https://example.com/42' }
    if (last !== undefined && last.text.includes('SLOW')) return { toolCalls: [{ name: 'gate', input: {} }] }
    return { text: `Done: ${(last?.text ?? '').slice(-90)}` }
  }
}

interface Harness {
  runner: Runner
  events: ChatEvent[]
  store: Store
  manager: HelperManager | null
}

function make(options: { helpers?: boolean; settings?: Partial<Settings>; cli?: CliHost } = {}): Harness {
  store ??= new Store(':memory:')
  const db = store
  const events: ChatEvent[] = []
  let runner: Runner | null = null
  const settings = settingsView({ ...DEFAULT_SETTINGS, ...READY, ...options.settings })
  const factory = (): ReturnType<typeof providerFor> | null =>
    fake === null ? null : providerFor({ provider: 'openai', key: 'test-key', baseUrl: fake.url, allowHttp: true })
  const manager =
    options.helpers === true
      ? new HelperManager({
          store: db,
          settings,
          secrets: secretsView('test-key'),
          providerFactory: factory,
          workerTools: buildWorkerToolset({ store: db }),
          deliver: async (note, chat) => {
            await runner?.deliver(note, chat)
          },
        })
      : null
  if (manager !== null) managers.push(manager)
  const deps: RunnerDeps = {
    store: db,
    settings,
    secrets: secretsView('test-key'),
    tools: [...buildToolset({ store: db, ...(manager === null ? {} : { helpers: manager }) }), gateTool],
    providerFactory: factory,
    emit: (event) => events.push(event),
    timeZone: 'UTC',
    ...(manager === null ? {} : { helpers: manager }),
    ...(options.cli === undefined ? {} : { cli: options.cli }),
  }
  runner = new Runner(deps)
  runners.push(runner)
  return { runner, events, store: db, manager }
}

function meta(row: ChatItem | undefined): Record<string, unknown> {
  return row === undefined ? {} : (JSON.parse(row.meta) as Record<string, unknown>)
}

function chatOf(row: ChatItem): string {
  const value = meta(row)['chat']
  return typeof value === 'string' ? value : MAIN_CHAT
}

async function rows(db: Store): Promise<ChatItem[]> {
  return db.list('chat_item')
}

function requestsWith(text: string): number {
  return (fake?.requests ?? []).filter((request) => JSON.stringify(request.body).includes(text)).length
}

describe('several chats at once', () => {
  it('runs two chats in parallel, each with its own rows, transcript and state', async () => {
    fake = await startFakeAi(script())
    const { runner, events, store: db } = make()

    const first = runner.send('SLOW job in the first chat')
    const second = runner.send('SLOW job in the other chat', [], OTHER)
    await waitFor(() => gates.length === 2)

    expect(runner.state(MAIN_CHAT).running).toBe(true)
    expect(runner.state(OTHER).running).toBe(true)
    expect(runner.state().running).toBe(true)
    expect(runner.states().map((info) => info.chat).sort()).toEqual([OTHER, MAIN_CHAT].sort())

    for (const release of gates.splice(0)) release()
    await Promise.all([first, second])

    const all = await rows(db)
    const mine = all.filter((row) => chatOf(row) === MAIN_CHAT)
    const other = all.filter((row) => chatOf(row) === OTHER)
    expect(mine.filter((row) => row.kind === 'user').map((row) => row.text)).toEqual(['SLOW job in the first chat'])
    expect(other.filter((row) => row.kind === 'user').map((row) => row.text)).toEqual(['SLOW job in the other chat'])
    expect(other.some((row) => row.kind === 'agent' && row.text === 'Finished the slow part.')).toBe(true)
    expect(mine.some((row) => row.kind === 'agent' && row.text === 'Finished the slow part.')).toBe(true)
    // Each chat keeps its own model transcript.
    const turns = await db.list('turn')
    expect(new Set(turns.map((turn) => turn.thread))).toEqual(new Set(['main', `chat:${OTHER}`]))
    expect(turns.filter((turn) => turn.thread === 'main').some((turn) => turn.json.includes('other chat'))).toBe(false)
    // Events name their chat; the first chat's look as they always did.
    expect(events).toContainEqual({ type: 'run_started' })
    expect(events).toContainEqual({ type: 'run_started', chat: OTHER })
    expect(events).toContainEqual({ type: 'run_finished', chat: OTHER })
    expect(runner.state(OTHER).running).toBe(false)
  })

  it('a helper started from a chat reports back to that chat', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make({ helpers: true })

    await runner.send('DELEGATE the price check', [], OTHER)
    await waitFor(async () => (await db.list('turn')).some((turn) => turn.thread === `chat:${OTHER}` && turn.json.includes('The price is R 42.')), 5000)
    await waitFor(async () => (await rows(db)).filter((row) => row.kind === 'agent' && chatOf(row) === OTHER).length === 2, 5000)

    const all = await rows(db)
    const helper = all.find((row) => row.kind === 'helper')
    expect(meta(helper)['chat']).toBe(OTHER)
    // The result came back as a turn in the same chat, never in the first one.
    expect(all.filter((row) => row.kind === 'agent' && chatOf(row) === MAIN_CHAT)).toHaveLength(0)
    expect(all.filter((row) => row.kind === 'agent' && chatOf(row) === OTHER).at(-1)?.text).toContain('R 42.')
  })

  it('branches a project chat from a message: history up to there, transcript included, the old chat untouched', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()

    await runner.send('first question about tax', [], OTHER)
    await runner.send('second question about leave', [], OTHER)
    const before = await rows(db)
    const firstReply = before.find((row) => row.kind === 'agent' && row.text.includes('first question about tax'))
    expect(firstReply).toBeDefined()

    const branch = await runner.branch(firstReply?.id ?? '')
    const after = await rows(db)
    const copied = after.filter((row) => chatOf(row) === branch)
    expect(copied.map((row) => row.kind)).toEqual(['user', 'agent', 'notice'])
    expect(copied[0]?.text).toBe('first question about tax')
    expect(meta(copied[2])['title']).toBe('Branch: first question about tax')
    expect(after.filter((row) => chatOf(row) === OTHER)).toHaveLength(before.length)

    const branchTurns = (await db.list('turn')).filter((turn) => turn.thread === `chat:${branch}`)
    expect(branchTurns.length).toBe(2)

    await runner.send('a follow up in the branch', [], branch)
    const last = fake.requests[fake.requests.length - 1]
    const sent = JSON.stringify(last?.body)
    expect(sent).toContain('first question about tax')
    expect(sent).not.toContain('second question about leave')
    expect((await rows(db)).filter((row) => chatOf(row) === OTHER)).toHaveLength(before.length)
  })

  it('never branches the main chat (8 Dec 2026): it is one conversation, New chat starts it fresh', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()
    await runner.send('a question in the main chat')
    const reply = (await rows(db)).find((row) => row.kind === 'agent')
    const before = (await rows(db)).length
    await expect(runner.branch(reply?.id ?? '')).rejects.toThrow(/main chat cannot be branched/)
    expect((await rows(db)).length).toBe(before)
  })
})

describe('New chat dividers, per chat', () => {
  it('a divider takes earlier turns out of its own chat only', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()
    await runner.send('remember the colour teal', [], OTHER)
    await runner.send('remember the number 7')
    await db.upsert('chat_item', { kind: 'notice', text: 'New chat', meta: JSON.stringify({ divider: true }) })
    await sleep(5)
    await runner.send('what colour did I say?', [], OTHER)
    expect(JSON.stringify(fake.requests.at(-1)?.body)).toContain('remember the colour teal')
    await runner.send('what number did I say?')
    expect(JSON.stringify(fake.requests.at(-1)?.body)).not.toContain('remember the number 7')
  })
})

describe('a message sent while the chat is busy (8 Dec 2026: no routing, no branching)', () => {
  it('is stored queued at once and handed to the running agent at its next step, with nothing cut off and no separate run', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make({ helpers: true })

    const running = runner.send('SLOW tidy the invoices')
    await waitFor(() => gates.length === 1)
    await runner.send("What's the weather in Durban on Friday?")
    // Stored before the agent has it, saying so: a restart now would still hand it over.
    const user = (await rows(db)).find((row) => row.text === "What's the weather in Durban on Friday?")
    expect(meta(user)).toMatchObject({ queued: true, delivered: false })
    expect(meta(user)['route']).toBeUndefined()
    // The step in flight is not cut off for it: the gate is still waiting, the run still going.
    expect(gates).toHaveLength(1)
    expect(runner.state(MAIN_CHAT).running).toBe(true)
    expect(runner.states().every((info) => info.alongside === 0)).toBe(true)

    for (const release of gates.splice(0)) release()
    await running
    // The same run read it at its next step, right after the gate's result, as his own words (no framing note).
    const reached = (fake?.requests ?? []).find((request) => JSON.stringify(request.body).includes('weather in Durban'))
    const body = JSON.stringify(reached?.body)
    expect(body).toContain('gate opened')
    expect(body.indexOf('gate opened')).toBeLessThan(body.indexOf('weather in Durban'))
    expect(body).not.toContain('You sort one message')
    expect(meta((await rows(db)).find((row) => row.id === user?.id))).toMatchObject({ queued: true, delivered: true })
    // No separate run: no helper row, and one turn thread.
    expect((await rows(db)).filter((row) => row.kind === 'helper')).toHaveLength(0)
    expect(new Set((await db.list('turn')).map((turn) => turn.thread))).toEqual(new Set(['main']))
  })

  it('keeps the order of several messages sent while it works', async () => {
    fake = await startFakeAi(script())
    const { runner } = make()

    const running = runner.send('SLOW write the report')
    await waitFor(() => gates.length === 1)
    await runner.send('ORDER-ONE make it short')
    await runner.send('ORDER-TWO and add a table')
    await runner.send('ORDER-THREE then send it to me')
    for (const release of gates.splice(0)) release()
    await running

    const body = JSON.stringify((fake?.requests ?? []).find((request) => JSON.stringify(request.body).includes('ORDER-ONE'))?.body)
    expect(body.indexOf('ORDER-ONE')).toBeGreaterThan(-1)
    expect(body.indexOf('ORDER-ONE')).toBeLessThan(body.indexOf('ORDER-TWO'))
    expect(body.indexOf('ORDER-TWO')).toBeLessThan(body.indexOf('ORDER-THREE'))
  })

  it('the typed word "stop" is only a message: the run is not stopped for it', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()

    const running = runner.send('SLOW a long job')
    await waitFor(() => gates.length === 1)
    await runner.send('stop')
    expect(gates).toHaveLength(1)
    expect(runner.state().running).toBe(true)
    for (const release of gates.splice(0)) release()
    await running
    const all = await rows(db)
    expect(all.some((row) => row.kind === 'notice' && row.text === 'Stopped')).toBe(false)
    // The agent read it as his words, after the gate's result.
    expect((fake?.requests ?? []).some((request) => /"(content|text)":"stop"/.test(JSON.stringify(request.body)))).toBe(true)
  })

  it('never loses a message when the person presses Stop: it starts the next turn', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()

    const running = runner.send('SLOW a long job')
    await waitFor(() => gates.length === 1)
    await runner.send('Actually, only do the first half')
    runner.stop()
    await running
    await waitFor(async () => (await rows(db)).some((row) => row.kind === 'agent' && row.text.includes('only do the first half')), 4000)

    const all = await rows(db)
    expect(meta(all.find((row) => row.text === 'Actually, only do the first half'))['delivered']).toBe(true)
    await waitFor(() => !runner.state().running, 4000)
  })

  it('a message from another chat (a project agent, a helper result) waits for the running turn the same way', async () => {
    fake = await startFakeAi(script())
    const { runner, store: db } = make()

    const running = runner.send('SLOW plan the trip')
    await waitFor(() => gates.length === 1)
    await runner.deliver('[Helper #h1 "Lookup" finished]\nPRICE-IS-42', MAIN_CHAT, { from: 'helper', name: 'Lookup', chat: '' })
    const row = (await rows(db)).find((item) => item.text.includes('PRICE-IS-42'))
    expect(meta(row)).toMatchObject({ queued: true, delivered: false })
    for (const release of gates.splice(0)) release()
    await running
    expect(requestsWith('PRICE-IS-42')).toBeGreaterThan(0)
    expect(meta((await rows(db)).find((item) => item.id === row?.id))['delivered']).toBe(true)
  })

  it('on a plan, goes in through the engine\'s own input as a message of its own, and the turn is never paused', async () => {
    const prompts: string[] = []
    const taken: string[] = []
    let aborted = false
    let toolText = ''
    const cli = {
      turn: async (request: CliTurnRequest) => {
        prompts.push(request.prompt)
        request.signal.addEventListener('abort', () => { aborted = true }, { once: true })
        // The turn runs an app tool; a message arrives while it works; the engine takes it at its next boundary.
        const gate = request.tools.find((tool) => tool.spec.name === 'gate')
        const result = gate === undefined ? '' : gate.run({}, request.context)
        await waitFor(() => request.messages?.waiting() === true, 4000)
        for (const release of gates.splice(0)) release()
        toolText = await result
        const notes = request.messages?.take() ?? []
        taken.push(...notes.map((note) => note.text))
        request.messages?.read(notes.map((note) => note.id))
        await request.onEvent({ type: 'said', text: 'Two pages it is.' })
        return { text: 'Two pages it is.' }
      },
    } as unknown as CliHost
    const { runner, store: db } = make({ settings: { mode: 'subscription', cli: 'claude' }, cli })

    const running = runner.send('Write the quarterly summary')
    await waitFor(() => gates.length === 1)
    await runner.send('Actually make it two pages, not one')
    await running

    // One engine turn: the message rode in as its own message, never inside the tool's result.
    expect(prompts).toHaveLength(1)
    expect(taken).toEqual(['Actually make it two pages, not one'])
    expect(toolText).toBe('gate opened')
    expect(aborted).toBe(false)
    const all = await rows(db)
    expect(meta(all.find((row) => row.text === 'Actually make it two pages, not one'))['delivered']).toBe(true)
    expect(all.some((row) => row.kind === 'notice' && row.text === 'Stopped')).toBe(false)
    expect(all.some((row) => row.kind === 'agent' && row.text === 'Two pages it is.')).toBe(true)
  })

  it('on a plan, a message read mid-turn gives the main agent a fresh count of tool calls', async () => {
    // 9 Dec 2026: messages he sent while it worked joined the running turn, its count never reset, and every
    // action past the fifth was refused until the app restarted.
    const answers: string[] = []
    const cli = {
      turn: async (request: CliTurnRequest) => {
        for (let i = 0; i < 6; i += 1) answers.push(request.refuse?.('Bash') ?? 'no cap')
        await waitFor(() => request.messages?.waiting() === true, 4000)
        const notes = request.messages?.take() ?? []
        request.messages?.read(notes.map((note) => note.id))
        answers.push(request.refuse?.('Bash') ?? 'no cap')
        return { text: 'Done.' }
      },
    } as unknown as CliHost
    const { runner } = make({ settings: { mode: 'subscription', cli: 'claude' }, cli })

    const running = runner.send('Check the server')
    await waitFor(() => answers.length === 6, 4000)
    await runner.send('And open the browser')
    await running

    expect(answers.slice(0, 5)).toEqual(['', '', '', '', ''])
    expect(answers[5]).toMatch(/^Refused/)
    // The new message is a new turn: its first action runs.
    expect(answers[6]).toBe('')
  })

  it('a message he sent from another device is his request: what he asked to send is not held', async () => {
    // 9 Dec 2026: his phone messages answered on another brain carried no request, so every send was held.
    const seen: string[] = []
    const cli = {
      turn: async (request: CliTurnRequest) => {
        seen.push(String(request.context.requestId ?? ''))
        return { text: 'Sent.' }
      },
    } as unknown as CliHost
    const { runner, store: db } = make({ settings: { mode: 'subscription', cli: 'claude' }, cli })
    const row = await db.upsert('chat_item', { kind: 'user', text: 'Send Sinqobile the summary on Slack', meta: JSON.stringify({ own: true, origin: { deviceId: 'phone', name: 'A35', kind: 'phone' } }) })
    expect(await runner.runPosted(MAIN_CHAT, row.id, row.text)).toBe(true)
    await waitFor(() => seen.length === 1, 4000)
    expect(seen[0]).toBe(row.id)
  })

  it('a voice note is how it answers: never counted, never refused, even past the limit', async () => {
    const answers: string[] = []
    const cli = {
      turn: async (request: CliTurnRequest) => {
        answers.push(request.refuse?.('mcp__agent__voice_note') ?? 'no cap')
        for (let i = 0; i < 5; i += 1) answers.push(request.refuse?.('Bash') ?? 'no cap')
        answers.push(request.refuse?.('mcp__agent__voice_note') ?? 'no cap')
        answers.push(request.refuse?.('Bash') ?? 'no cap')
        return { text: 'Done.' }
      },
    } as unknown as CliHost
    const { runner } = make({ settings: { mode: 'subscription', cli: 'claude' }, cli })
    await runner.send('Answer me in a voice note')
    // The first voice note did not use one of the five; the one after the limit still goes out.
    expect(answers.slice(0, 7)).toEqual(['', '', '', '', '', '', ''])
    expect(answers[7]).toMatch(/^Refused/)
  })

  it('on a plan, a message the engine never took in starts the next turn with it, in order', async () => {
    const prompts: string[] = []
    const cli = {
      turn: async (request: CliTurnRequest) => {
        prompts.push(request.prompt)
        if (prompts.length === 1) {
          await waitFor(() => request.messages?.waiting() === true, 4000)
          await sleep(30)
          // Taken, then handed back unread (the turn ended first): it waits again, first in line.
          const notes = request.messages?.take() ?? []
          request.messages?.putBack(notes.map((note) => note.id))
          return { text: 'First part done.' }
        }
        await request.onEvent({ type: 'said', text: 'Did the rest.' })
        return { text: 'Did the rest.' }
      },
    } as unknown as CliHost
    const { runner, store: db } = make({ settings: { mode: 'subscription', cli: 'claude' }, cli })

    const running = runner.send('Write the summary')
    await waitFor(() => prompts.length === 1)
    await runner.send('PLAN-ONE shorter')
    await runner.send('PLAN-TWO with a table')
    await running

    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.indexOf('PLAN-ONE')).toBeGreaterThan(-1)
    expect(prompts[1]?.indexOf('PLAN-ONE')).toBeLessThan(prompts[1]?.indexOf('PLAN-TWO') ?? -1)
    expect(prompts[1]).not.toContain('paused')
    const all = await rows(db)
    expect(all.filter((row) => row.text.startsWith('PLAN-')).every((row) => meta(row)['delivered'] === true)).toBe(true)
  })
})
