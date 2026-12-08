/**
 * His messages are never lost and never wait for a sorting step (8 Dec 2026, his decision: no routing, no branching,
 * no runs alongside). A message sent while a chat's agent works is stored at once, queued and not delivered, and handed
 * to that same running agent at its next step as a message of its own; nothing in flight is cut off for it. The agent
 * decides itself whether to fold it in or hand it to a helper. Nothing is lost or given twice, across a restart too.
 *
 * Also here: the main agent's hard cap of tool calls a turn, and the fork helper that starts with the conversation.
 * A helper is still steered as before: a steer cuts its slow read short.
 *
 * Real Runner, real HelperManager, real Store; a scripted in-process model that records every request with its time
 * and whether it was cut off, and slow fake tools that record whether they were aborted.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CUT_SHORT_RESULT,
  DEFAULT_SETTINGS,
  MAIN_CHAT,
  NOT_RUN_RESULT,
  type ChatItem,
  type Completion,
  type JsonObject,
  type LlmProvider,
  type Msg,
  type Settings,
  type Tool,
} from '@agent/core'

import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import type { CliHost, CliTurnRequest } from '../src/main/runtime/cli-host'
import { HelperManager } from '../src/main/runtime/helpers'
import { helperTools } from '../src/main/tools/helpers'
import { Runner, type RunnerDeps } from '../src/main/runtime/runner'
import { isInterruptible, readOnlyCommand } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

const READY: Partial<Settings> = { hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false }

interface Call {
  at: number
  text: string
  aborted: boolean
  done: boolean
}

/** A scripted model: `reply` sees everything the request carried, as text, and may take its time (cut off by the signal). */
function scripted(reply: (text: string, index: number) => { text?: string; calls?: Array<{ name: string; input: JsonObject }>; delayMs?: number }): { provider: LlmProvider; calls: Call[] } {
  const calls: Call[] = []
  let seq = 0
  const provider: LlmProvider = {
    name: 'scripted',
    complete: async (_system: string, messages: Msg[], _tools, _model, _max, signal?: AbortSignal): Promise<Completion> => {
      const text = JSON.stringify(messages)
      const call: Call = { at: Date.now(), text, aborted: false, done: false }
      calls.push(call)
      const out = reply(text, calls.length - 1)
      if ((out.delayMs ?? 0) > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, out.delayMs)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            call.aborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        })
      }
      call.done = true
      const blocks = (out.calls ?? []).map((each) => ({ t: 'call' as const, id: `c${++seq}`, name: each.name, input: each.input }))
      return {
        message: { role: 'ASSISTANT', blocks: [...(out.text === undefined ? [] : [{ t: 'text' as const, text: out.text }]), ...blocks] },
        stopReason: blocks.length > 0 ? 'tool_calls' : 'stop',
        usage: { inputTokens: 0, outputTokens: 0 },
      }
    },
  }
  return { provider, calls }
}

interface Probe {
  started: number
  ended: number
  aborted: boolean
  runs: number
}

/** A slow tool under a given name: waits `ms` (or until its signal aborts), and says what happened to it. */
function slowTool(name: string, ms: number, result: string): { tool: Tool; probe: Probe } {
  const probe: Probe = { started: 0, ended: 0, aborted: false, runs: 0 }
  const tool: Tool = {
    spec: { name, description: `Slow ${name}.`, schema: { type: 'object', properties: {} } },
    run: (_input, ctx) =>
      new Promise<string>((resolve) => {
        probe.runs += 1
        probe.started = Date.now()
        const timer = setTimeout(() => {
          probe.ended = Date.now()
          resolve(result)
        }, ms)
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          probe.aborted = true
          probe.ended = Date.now()
          resolve('aborted')
        }, { once: true })
      }),
  }
  return { tool, probe }
}

const stores: Store[] = []
const runners: Runner[] = []
const managers: HelperManager[] = []
const temps: string[] = []

afterEach(async () => {
  for (const runner of runners.splice(0)) runner.dispose()
  for (const manager of managers.splice(0)) await manager.stopAll()
  await sleep(30)
  for (const store of stores.splice(0)) store.close()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeRunner(options: {
  provider: LlmProvider
  tools: Tool[]
  store?: Store
  helpers?: boolean
  /** With helpers: the runner gets the real delegate and helper_* tools over them. */
  delegate?: boolean
  now?: () => number
  settings?: Partial<Settings>
  cli?: CliHost
}): { runner: Runner; store: Store; manager: HelperManager | null } {
  const store = options.store ?? new Store(':memory:')
  if (options.store === undefined) stores.push(store)
  const settings = settingsView({ ...DEFAULT_SETTINGS, ...READY, ...options.settings })
  let runner: Runner | null = null
  const manager = options.helpers === true
    ? new HelperManager({
        store,
        settings,
        secrets: secretsView('test-key'),
        providerFactory: () => options.provider,
        workerTools: options.tools,
        deliver: async (note, chat) => {
          await runner?.deliver(note, chat)
        },
      })
    : null
  if (manager !== null) managers.push(manager)
  const deps: RunnerDeps = {
    store,
    settings,
    secrets: secretsView('test-key'),
    tools: options.delegate === true && manager !== null ? [...options.tools, ...helperTools(manager)] : options.tools,
    providerFactory: () => options.provider,
    timeZone: 'UTC',
    ...(manager === null ? {} : { helpers: manager }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.cli === undefined ? {} : { cli: options.cli }),
  }
  runner = new Runner(deps)
  runners.push(runner)
  return { runner, store, manager }
}

function meta(row: ChatItem | undefined): Record<string, unknown> {
  return row === undefined ? {} : (JSON.parse(row.meta) as Record<string, unknown>)
}

/** A helper's first request: its brief is the only message (the main agent's requests carry the conversation). */
function isBrief(text: string, word: string): boolean {
  return text.includes(word) && (JSON.parse(text) as unknown[]).length === 1
}

async function userRow(store: Store, text: string): Promise<ChatItem | undefined> {
  return (await store.list('chat_item')).find((row) => row.kind === 'user' && row.text === text)
}

describe('a message sent while the agent works reaches it at its next step', () => {
  it('lets a slow read finish (nothing is cut off) and the agent reads the message right after its result', async () => {
    const read = slowTool('web_fetch', 400, 'the page')
    const { provider, calls } = scripted((text) => {
      if (text.includes('BUSY-NOTE')) return { text: 'Read your note too.' }
      if (text.includes('"t":"result"')) return { text: 'Read the page.' }
      return { calls: [{ name: 'web_fetch', input: { url: 'https://example.com' } }] }
    })
    const { runner, store } = makeRunner({ provider, tools: [read.tool] })

    const running = runner.send('Read the long report page')
    await waitFor(() => read.probe.started > 0, 3000)
    await runner.send('BUSY-NOTE and the appendix')
    expect(meta(await userRow(store, 'BUSY-NOTE and the appendix'))).toMatchObject({ queued: true, delivered: false })
    await running

    expect(read.probe.aborted).toBe(false)
    const reached = calls.find((call) => call.text.includes('BUSY-NOTE'))
    expect(reached?.text).toContain('the page')
    expect(reached?.text).not.toContain(CUT_SHORT_RESULT.slice(0, 40))
    expect(reached?.text.indexOf('the page')).toBeLessThan(reached?.text.indexOf('BUSY-NOTE') ?? -1)
    expect(calls.filter((call) => call.text.includes('BUSY-NOTE'))).toHaveLength(1)
    expect(meta(await userRow(store, 'BUSY-NOTE and the appendix'))['delivered']).toBe(true)
  })

  it('never cuts off the model step in flight: the message waits for it and goes into the next one', async () => {
    const { provider, calls } = scripted((text, index) => {
      if (index === 0) return { text: 'First answer.', delayMs: 300 }
      return { text: text.includes('MODEL-NOTE') ? 'Got the follow-up.' : 'other' }
    })
    const { runner, store } = makeRunner({ provider, tools: [] })

    const running = runner.send('Draft the reply')
    await waitFor(() => calls.length === 1, 3000)
    await runner.send('MODEL-NOTE sign it from me')
    await running

    expect(calls[0]?.aborted).toBe(false)
    expect(calls[0]?.done).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.text).toContain('MODEL-NOTE')
    const replies = (await store.list('chat_item')).filter((row) => row.kind === 'agent').map((row) => row.text)
    expect(replies).toEqual(['First answer.', 'Got the follow-up.'])
  })

  it('runs every call the model already chose, then hands the message over', async () => {
    const first = slowTool('files_write', 200, 'written')
    const second = slowTool('memory_save', 50, 'saved')
    const { provider, calls } = scripted((text) => {
      if (text.includes('CALLS-NOTE')) return { text: 'Noted.' }
      if (text.includes('"t":"result"')) return { text: 'Both done.' }
      return { calls: [{ name: 'files_write', input: {} }, { name: 'memory_save', input: {} }] }
    })
    const { runner } = makeRunner({ provider, tools: [first.tool, second.tool] })

    const running = runner.send('Save the notes')
    await waitFor(() => first.probe.started > 0, 3000)
    await runner.send('CALLS-NOTE thanks')
    await running

    expect(first.probe.runs).toBe(1)
    expect(second.probe.runs).toBe(1)
    const reached = calls.find((call) => call.text.includes('CALLS-NOTE'))
    expect(reached?.text).not.toContain(NOT_RUN_RESULT.slice(0, 30))
  })

  it('never starts a run alongside, even with helpers there to run one', async () => {
    const gate = slowTool('files_write', 300, 'written')
    const { provider } = scripted((text) => (text.includes('"t":"result"') ? { text: 'done' } : { calls: [{ name: 'files_write', input: {} }] }))
    const { runner, store } = makeRunner({ provider, tools: [gate.tool], helpers: true })

    const running = runner.send('Write the file')
    await waitFor(() => gate.probe.started > 0, 3000)
    await runner.send("What's the weather in Durban on Friday? Something completely different.")
    expect(runner.states().every((info) => info.alongside === 0)).toBe(true)
    await running
    expect((await store.list('chat_item')).filter((row) => row.kind === 'helper')).toHaveLength(0)
  })
})

describe("the main agent's hard cap: 5 tool calls a turn, then helpers", () => {
  function counter(name: string): { tool: Tool; count: () => number } {
    let runs = 0
    return {
      tool: { spec: { name, description: `Counts ${name}.`, schema: { type: 'object', properties: {} } }, run: async () => `ran ${name} ${++runs}` },
      count: () => runs,
    }
  }

  it('refuses the 6th call with a note to delegate, and counts memory and task tools too', async () => {
    const memory = counter('memory_search')
    const task = counter('task_add')
    const { provider, calls } = scripted((text) => {
      if (text.includes('"t":"result"')) return { text: 'Handing the rest over.' }
      return { calls: [...Array.from({ length: 3 }, () => ({ name: 'memory_search', input: {} })), ...Array.from({ length: 4 }, () => ({ name: 'task_add', input: {} }))] }
    })
    const { runner } = makeRunner({ provider, tools: [memory.tool, task.tool] })
    await runner.send('Plan my week')

    expect(memory.count() + task.count()).toBe(5)
    expect(task.count()).toBe(2)
    const second = calls[1]?.text ?? ''
    expect(second.split('Refused: you have used your 5 tool calls').length - 1).toBe(2)
    expect(second).toContain('delegate')
  })

  it('still lets delegate hand the work on after the cap', async () => {
    const memory = counter('memory_search')
    const { provider } = scripted((text) => {
      if (isBrief(text, 'HELPER-JOB')) return { text: 'helper done' }
      if (text.includes('"t":"result"')) return { text: 'Handed it over.' }
      return { calls: [...Array.from({ length: 6 }, () => ({ name: 'memory_search', input: {} })), { name: 'delegate', input: { tasks: [{ label: 'Rest', brief: 'HELPER-JOB do the rest' }] } }] }
    })
    const { runner, store } = makeRunner({ provider, tools: [memory.tool], helpers: true, delegate: true })
    await runner.send('Sort out the move')

    expect(memory.count()).toBe(5)
    await waitFor(async () => (await store.list('chat_item')).some((row) => row.kind === 'helper'), 3000)
  })

  it('does not cap a project chat agent', async () => {
    const memory = counter('memory_search')
    const { provider } = scripted((text) => (text.includes('"t":"result"') ? { text: 'done' } : { calls: Array.from({ length: 7 }, () => ({ name: 'memory_search', input: {} })) }))
    const { runner } = makeRunner({ provider, tools: [memory.tool] })
    await runner.send('Look everything up', [], 'cprojectchat01')
    expect(memory.count()).toBe(7)
  })

  it('on a plan, counts app tools and the engine\'s own tools alike, and refuses past the cap', async () => {
    const memory = counter('memory_search')
    const answers: string[] = []
    let refusal = ''
    const cli = {
      turn: async (request: CliTurnRequest) => {
        const tool = request.tools.find((each) => each.spec.name === 'memory_search') as Tool
        for (let i = 0; i < 3; i++) answers.push(await tool.run({}, request.context))
        // Claude's own tools go through `refuse` before they run (cli-agent.ts PreToolUse).
        expect(request.refuse?.('Bash')).toBe('')
        expect(request.refuse?.('WebSearch')).toBe('')
        refusal = request.refuse?.('Read') ?? 'none'
        answers.push(await tool.run({}, request.context))
        expect(request.refuse?.('mcp__agent__delegate')).toBe('')
        return { text: 'ok' }
      },
    } as unknown as CliHost
    const { runner } = makeRunner({ provider: scripted(() => ({ text: 'x' })).provider, tools: [memory.tool], settings: { mode: 'subscription', cli: 'claude' }, cli })
    await runner.send('Check my notes')

    expect(memory.count()).toBe(3)
    expect(refusal).toContain('Refused: you have used your 5 tool calls')
    expect(answers.at(-1)).toContain('Refused')
  })

  it('a project chat on a plan gets no cap at all', async () => {
    let refuse: unknown = 'unset'
    const cli = {
      turn: async (request: CliTurnRequest) => {
        refuse = request.refuse
        return { text: 'ok' }
      },
    } as unknown as CliHost
    const { runner } = makeRunner({ provider: scripted(() => ({ text: 'x' })).provider, tools: [], settings: { mode: 'subscription', cli: 'claude' }, cli })
    await runner.send('Work on it', [], 'cprojectchat02')
    expect(refuse).toBeUndefined()
  })
})

describe('the fork helper (delegate withContext)', () => {
  it('starts with the conversation so far; a normal helper gets only its brief', async () => {
    const helperCalls: string[] = []
    const { provider } = scripted((text) => {
      if (isBrief(text, 'FORK-JOB') || isBrief(text, 'PLAIN-JOB')) {
        helperCalls.push(text)
        return { text: 'helper done' }
      }
      if (text.includes('"t":"result"')) return { text: 'Set two helpers going.' }
      if (text.includes('GO-FORK')) {
        return { calls: [{ name: 'delegate', input: { tasks: [{ label: 'Forked', brief: 'FORK-JOB write the reply', withContext: true }, { label: 'Plain', brief: 'PLAIN-JOB check the date' }] } }] }
      }
      return { text: 'Noted the code word.' }
    })
    const { runner, store } = makeRunner({ provider, tools: [], helpers: true, delegate: true })
    await runner.send('Remember the code word PINEAPPLE-42 for later')
    await runner.send('GO-FORK now')
    await waitFor(() => helperCalls.length === 2, 5000)

    const forked = helperCalls.find((text) => text.includes('FORK-JOB')) ?? ''
    const plain = helperCalls.find((text) => text.includes('PLAIN-JOB')) ?? ''
    expect(forked).toContain('PINEAPPLE-42')
    expect(forked).toContain('Noted the code word.')
    expect(forked).toContain('You are a fork helper')
    expect(forked.indexOf('FORK-JOB')).toBeLessThan(forked.indexOf('PINEAPPLE-42'))
    expect(plain).not.toContain('PINEAPPLE-42')
    // The card keeps a short label.
    const card = (await store.list('chat_item')).find((row) => row.kind === 'helper' && row.text.includes('FORK-JOB'))
    expect(meta(card)['label']).toBe('Forked')
  })
})

describe('nothing lost, nothing twice, across a restart', () => {
  it('a busy message the agent never had is delivered once after a restart, and never again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'never-queued-'))
    temps.push(dir)
    const file = join(dir, 'agent.db')
    const gate: Tool = {
      spec: { name: 'files_write', description: 'Slow write.', schema: { type: 'object', properties: {} } },
      run: (_input, ctx) => new Promise<string>((resolve) => ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true })),
    }
    const first = scripted((text) => (text.includes('"t":"result"') ? { text: 'ok' } : { calls: [{ name: 'files_write', input: {} }] }))
    const storeA = new Store(file)
    const a = makeRunner({ provider: first.provider, tools: [gate], store: storeA })
    const running = a.runner.send('Deploy the docs site')
    await waitFor(() => first.calls.length === 1, 3000)
    await sleep(50)
    await a.runner.send('also RESTART-NOTE add the changelog page')
    expect(meta(await userRow(storeA, 'also RESTART-NOTE add the changelog page'))['delivered']).toBe(false)
    // The app quits mid-turn (an install, a crash): the message was never read.
    a.runner.dispose()
    runners.splice(runners.indexOf(a.runner), 1)
    await running
    await sleep(50)
    expect(first.calls.some((call) => call.text.includes('RESTART-NOTE'))).toBe(false)
    expect(meta(await userRow(storeA, 'also RESTART-NOTE add the changelog page'))['delivered']).toBe(false)
    storeA.close()

    // Next start: delivered once.
    const second = scripted(() => ({ text: 'Added the changelog page too.' }))
    const storeB = new Store(file)
    const b = makeRunner({ provider: second.provider, tools: [gate], store: storeB })
    await b.runner.restore()
    await waitFor(async () => (await storeB.list('chat_item')).some((row) => row.kind === 'agent' && row.text === 'Added the changelog page too.'), 5000)
    await waitFor(async () => meta(await userRow(storeB, 'also RESTART-NOTE add the changelog page'))['delivered'] === true, 3000)
    expect(second.calls.filter((call) => call.text.includes('RESTART-NOTE'))).toHaveLength(1)
    b.runner.dispose()
    runners.splice(runners.indexOf(b.runner), 1)
    await sleep(50)
    storeB.close()

    // And the start after that: nothing again.
    const third = scripted(() => ({ text: 'should not run' }))
    const storeC = new Store(file)
    stores.push(storeC)
    const c = makeRunner({ provider: third.provider, tools: [gate], store: storeC })
    await c.runner.restore()
    await sleep(300)
    expect(third.calls).toHaveLength(0)
  })

  it('a message already in the transcript (handed over just before the restart) is only marked, never sent again', async () => {
    const { provider, calls } = scripted(() => ({ text: 'should not run' }))
    const { runner, store } = makeRunner({ provider, tools: [] })
    const row = await store.upsert('chat_item', { kind: 'user', text: 'DEDUPE-NOTE use blue', meta: JSON.stringify({ queued: true, delivered: false }) })
    await sleep(5)
    await store.upsert('turn', { thread: 'main', json: JSON.stringify({ role: 'USER', blocks: [{ t: 'text', text: 'DEDUPE-NOTE use blue' }] }) })
    await runner.restore()
    await sleep(300)
    expect(calls).toHaveLength(0)
    expect(meta((await store.list('chat_item')).find((item) => item.id === row.id))['delivered']).toBe(true)
  })

  it('restores several in the order they were sent, as one turn', async () => {
    const { provider, calls } = scripted(() => ({ text: 'Both done.' }))
    const { runner, store } = makeRunner({ provider, tools: [] })
    await store.upsert('chat_item', { kind: 'user', text: 'RESTORE-ONE first', meta: JSON.stringify({ queued: true, delivered: false }) })
    await sleep(5)
    await store.upsert('chat_item', { kind: 'user', text: 'RESTORE-TWO second', meta: JSON.stringify({ queued: true, delivered: false }) })
    await runner.restore()
    await waitFor(() => calls.length === 1, 3000)
    const text = calls[0]?.text ?? ''
    expect(text.indexOf('RESTORE-ONE')).toBeGreaterThan(-1)
    expect(text.indexOf('RESTORE-ONE')).toBeLessThan(text.indexOf('RESTORE-TWO'))
    await waitFor(async () => (await store.list('chat_item')).filter((row) => row.text.startsWith('RESTORE-')).every((row) => meta(row)['delivered'] === true), 3000)
  })

  it('rows from the days of routing still load: a message still being sorted is delivered, one sent alongside is not', async () => {
    const { provider, calls } = scripted(() => ({ text: 'Picked it up.' }))
    const { runner, store } = makeRunner({ provider, tools: [] })
    await store.upsert('chat_item', { kind: 'user', text: 'LEGACY-PENDING check the boiler', meta: JSON.stringify({ route: 'pending' }) })
    await store.upsert('chat_item', { kind: 'user', text: 'LEGACY-SIDE weather', meta: JSON.stringify({ route: 'alongside', helper: 'h9', delivered: '' }) })
    await store.upsert('chat_item', { kind: 'helper', text: 'LEGACY-SIDE weather', meta: JSON.stringify({ side: true, ask: 'x', state: 'done', result: 'sunny' }) })
    await runner.restore()
    await waitFor(() => calls.length === 1, 3000)
    await sleep(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.text).toContain('LEGACY-PENDING')
    expect(calls[0]?.text).not.toContain('LEGACY-SIDE')
  })
})

describe('helpers: a steer cuts off a slow read the same way', () => {
  it('helper_steer during a slow read-only tool reaches the helper within seconds and aborts the read', async () => {
    const read = slowTool('browser_wait_for', 30_000, 'never came')
    const { provider, calls } = scripted((text) => {
      if (text.includes('STEER-NOW')) return { text: 'Switched to the PDF.' }
      if (text.includes('HELPER-BRIEF')) return text.includes('"t":"result"') ? { text: 'done' } : { calls: [{ name: 'browser_wait_for', input: { text: 'Loaded' } }] }
      return { text: 'main' }
    })
    const store = new Store(':memory:')
    stores.push(store)
    const manager = new HelperManager({
      store,
      settings: settingsView({ ...DEFAULT_SETTINGS, ...READY }),
      secrets: secretsView('test-key'),
      providerFactory: () => provider,
      workerTools: [read.tool],
      deliver: async () => undefined,
    })
    managers.push(manager)
    await manager.delegate([{ label: 'Reader', brief: 'HELPER-BRIEF wait for the page' }])
    await waitFor(() => read.probe.started > 0, 3000)
    const helper = (await store.list('chat_item')).find((row) => row.kind === 'helper')
    const sentAt = Date.now()
    await manager.steer(helper?.id ?? '', 'STEER-NOW read the PDF instead')
    const reached = await waitFor(() => calls.find((call) => call.text.includes('STEER-NOW')) ?? null, 3000)
    expect(reached.at - sentAt).toBeLessThan(2000)
    expect(read.probe.aborted).toBe(true)
    expect(reached.text).toContain(CUT_SHORT_RESULT.slice(0, 40))
  })
})

describe('which calls may be cut off', () => {
  it('reads and waits yes; writes, sends, deploys and unknown tools no', () => {
    for (const name of ['memory_search', 'web_fetch', 'browser_wait_for', 'browser_read', 'files_read', 'mcp__agent__memory_get', 'Read', 'Grep']) expect(isInterruptible(name)).toBe(true)
    for (const name of ['files_write', 'memory_save', 'apps_run', 'webapp_run', 'browser_click', 'request_approval', 'notify_user', 'Edit', 'Write', 'some_new_tool']) expect(isInterruptible(name)).toBe(false)
    expect(isInterruptible('shell_run', { command: 'sleep 30' })).toBe(true)
    expect(isInterruptible('Bash', { command: 'git status && git log --oneline -5 | head' })).toBe(true)
    expect(isInterruptible('shell_run', { command: 'git push origin devices' })).toBe(false)
    expect(isInterruptible('shell_run', { command: 'echo hi > out.txt' })).toBe(false)
    expect(isInterruptible('shell_run', { command: 'ls $(rm -rf x)' })).toBe(false)
    expect(isInterruptible('shell_run', { command: 'curl -X POST https://x' })).toBe(false)
    expect(isInterruptible('browser_fetch', { url: '/api' })).toBe(true)
    expect(isInterruptible('browser_fetch', { url: '/api', method: 'POST', body: '{}' })).toBe(false)
    expect(isInterruptible('device_tool', { tool: 'browser_read', args: {} })).toBe(true)
    expect(isInterruptible('device_tool', { tool: 'shell_run', args: { command: 'npm publish' } })).toBe(false)
    expect(readOnlyCommand('find . -name x -delete')).toBe(false)
    expect(readOnlyCommand("sed -i 's/a/b/' f")).toBe(false)
    expect(readOnlyCommand('Start-Sleep -Seconds 20')).toBe(true)
  })
})
