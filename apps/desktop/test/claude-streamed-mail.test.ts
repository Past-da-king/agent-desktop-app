import { NoteBell } from '@agent/core'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'

import { runCliTurn } from '../src/main/runtime/cli-agent'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))

describe('Claude streamed mail', () => {
  it.each(['Another helper finished', 'A new question from the person'])(
    'settles a completed reply before Claude reads %s',
    async (joined) => {
      const notes = [{ id: 'joined', text: joined }]
      const order: string[] = []
      query.mockImplementation(({ prompt }: { prompt: AsyncGenerator<SDKUserMessage> }) => (async function* () {
        await prompt.next()
        const next = (await prompt.next()).value as SDKUserMessage
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'The build is ready.' }] } }
        yield { type: 'result', subtype: 'success', result: 'The build is ready.' }
        yield { type: 'user', isReplay: true, uuid: next.uuid, message: { content: joined } }
        yield { type: 'result', subtype: 'success', result: 'QUIET' }
      })())
      await runCliTurn({
        cli: 'claude', program: null, system: '', prompt: 'Build finished', images: [],
        sessionId: null, mcp: { url: 'http://127.0.0.1:1', token: '' }, workDir: '.',
        signal: new AbortController().signal,
        onEvent: async (event) => { if (event.type === 'said') order.push(event.text) },
        onTurnCompleted: async () => { order.push('completed') },
        messages: {
          take: () => notes.splice(0), waiting: () => notes.length > 0, hold: () => false,
          read: async () => { order.push('joined') }, putBack: () => undefined, bell: new NoteBell(),
        },
      })
      expect(order).toEqual(['The build is ready.', 'completed', 'joined', 'QUIET', 'completed'])
    },
  )

  it('uses the result audience before rendering, and renders each completed answer once', async () => {
    const notes = [{ id: 'joined', text: 'Joined question' }]
    const events: string[] = []
    query.mockImplementation(({ prompt }: { prompt: AsyncGenerator<SDKUserMessage> }) => (async function* () {
      await prompt.next()
      const joined = (await prompt.next()).value as SDKUserMessage
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }] } }
      yield { type: 'result', subtype: 'success', result: 'One. Two.' }
      yield { type: 'result', subtype: 'success', result: 'One. Two.', user_message_uuid: joined.uuid }
    })())
    await runCliTurn({
      cli: 'claude', program: null, system: '', prompt: 'Start', images: [],
      sessionId: null, mcp: { url: 'http://127.0.0.1:1', token: '' }, workDir: '.',
      signal: new AbortController().signal,
      onEvent: async (event) => { if (event.type === 'said') events.push(event.text) },
      onTurnCompleted: async () => { events.push('complete') },
      messages: {
        take: () => notes.splice(0), waiting: () => notes.length > 0, hold: () => false,
        read: async () => { events.push('ack') }, putBack: () => undefined, bell: new NoteBell(),
      },
    })
    expect(events).toEqual(['One. Two.', 'complete', 'ack', 'One. Two.', 'complete'])
  })

  it('retains the last answer when the SDK closes cleanly without a result event', async () => {
    const events: string[] = []
    query.mockImplementation(() => (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Internal draft.' }] } }
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Final answer.' }] } }
    })())
    await runCliTurn({
      cli: 'claude', program: null, system: '', prompt: 'Start', images: [],
      sessionId: null, mcp: { url: 'http://127.0.0.1:1', token: '' }, workDir: '.',
      signal: new AbortController().signal,
      onEvent: async (event) => { if (event.type === 'said') events.push(event.text) },
      onTurnCompleted: async () => { events.push('complete') },
    })
    expect(events).toEqual(['Final answer.', 'complete'])
  })

  it.each([
    { kind: 'combined replay', unread: false },
    { kind: 'result IDs', unread: false },
    { kind: 'result IDs', unread: true },
  ])('settles answered mail on $kind (unread: $unread)', async ({ kind, unread }) => {
    const notes = [
      { id: 'one', text: 'First update' },
      { id: 'two', text: 'Second update' },
      ...(unread ? [{ id: 'three', text: 'Still unread' }] : []),
    ]
    let saved = false
    let inputClosed = false
    const read = vi.fn(async (_ids: string[]) => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      saved = true
    })
    const putBack = vi.fn()
    query.mockImplementation(({ prompt }: { prompt: AsyncGenerator<SDKUserMessage> }) => (async function* () {
      await prompt.next()
      const first = (await prompt.next()).value as SDKUserMessage
      const second = (await prompt.next()).value as SDKUserMessage
      if (unread) await prompt.next()
      if (kind === 'combined replay') {
        yield { type: 'user', isReplay: true, message: { content: 'First update\nSecond update' } }
      }
      yield { type: 'result', subtype: 'success', result: 'Answered', ...(kind === 'result IDs' ? { user_message_uuids: [first.uuid, second.uuid] } : {}) }
      if (!unread && saved) inputClosed = (await prompt.next()).done === true
    })())
    const result = await runCliTurn({
      cli: 'claude', program: null, system: '', prompt: 'Start', images: [],
      sessionId: null, mcp: { url: 'http://127.0.0.1:1', token: '' }, workDir: '.',
      signal: new AbortController().signal, onEvent: async () => undefined,
      messages: { take: () => notes.splice(0), waiting: () => notes.length > 0, hold: () => false, read, putBack, bell: new NoteBell() },
    })
    expect(result.text).toBe('Answered')
    expect(read).toHaveBeenCalledExactlyOnceWith(['one', 'two'])
    if (unread) expect(putBack).toHaveBeenCalledExactlyOnceWith(['three'])
    else {
      expect(inputClosed).toBe(true)
      expect(putBack).not.toHaveBeenCalled()
    }
  })
})
