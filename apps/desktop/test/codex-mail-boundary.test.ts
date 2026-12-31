import { NoteBell } from '@agent/core'
import { expect, it, vi } from 'vitest'

import { runCliTurn } from '../src/main/runtime/cli-agent'

const { run } = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('@openai/codex-sdk', () => ({
  Codex: class {
    startThread() { return { runStreamed: run } }
    resumeThread() { return { runStreamed: run } }
  },
}))

it('settles an already-written answer before a paused Codex turn reads joined mail', async () => {
  const events: string[] = []
  const notes = [{ id: 'joined', text: 'Joined report' }]
  run.mockImplementationOnce(async (_input, { signal }: { signal: AbortSignal }) => ({
    events: (async function* () {
      yield { type: 'thread.started', thread_id: 'sample-thread' }
      yield { type: 'item.completed', item: { type: 'agent_message', text: 'Ready.' } }
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })(),
  })).mockImplementationOnce(async () => ({
    events: (async function* () {
      yield { type: 'item.completed', item: { type: 'agent_message', text: 'QUIET' } }
      yield { type: 'turn.completed' }
    })(),
  }))
  await runCliTurn({
    cli: 'codex', program: null, system: '', prompt: 'Start', images: [], sessionId: null,
    mcp: { url: 'http://127.0.0.1:1', token: '' }, workDir: '.', signal: new AbortController().signal,
    onEvent: async (event) => { if (event.type === 'said') events.push(event.text) },
    onTurnCompleted: async () => { events.push('complete') },
    messages: {
      take: () => notes.splice(0), waiting: () => notes.length > 0, hold: () => false,
      read: async () => { events.push('ack') }, putBack: () => undefined, bell: new NoteBell(),
    },
  })
  expect(events).toEqual(['Ready.', 'complete', 'ack', 'QUIET', 'complete'])
})
