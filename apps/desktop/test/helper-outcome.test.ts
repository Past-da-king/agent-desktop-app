/**
 * A helper that did not finish its job never reads as finished (22 Dec 2026). Its run ending is not the job being
 * done: the helper has to say complete, partial or blocked, and complete needs proof (a link, a commit, a file path
 * or a check it ran). Anything else reaches the agent that started it as "ended: <what is missing>", with the
 * helper's own words intact, and helpers_status says the same.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, schema, type JsonObject, type LlmProvider, type Settings, type Tool } from '@agent/core'

import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { HelperManager, outcomeOf, type OffloadLink } from '../src/main/runtime/helpers'
import { buildWorkerToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

const READY: Partial<Settings> = { ...DEFAULT_SETTINGS, hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', notifications: false }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

const look: Tool = { spec: { name: 'look', description: 'Looks.', schema: schema([], {}) }, run: async () => 'looked' }

type Step = string | { call: string }

/** Helpers whose AI gives these answers in turn, and what their creator was told. */
function harness(answers: Step[], offload?: OffloadLink) {
  const db = new Store(':memory:')
  const delivered: string[] = []
  const systems: string[] = []
  let at = 0
  const provider: LlmProvider = {
    name: 'scripted',
    complete: async (system) => {
      systems.push(system)
      const step = answers[Math.min(at++, answers.length - 1)] ?? ''
      return typeof step === 'string'
        ? { message: { role: 'ASSISTANT', blocks: [{ t: 'text', text: step }] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } }
        : { message: { role: 'ASSISTANT', blocks: [{ t: 'call', id: `c${at}`, name: step.call, input: {} as JsonObject }] }, stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
  const manager = new HelperManager({
    store: db,
    settings: settingsView(READY),
    secrets: secretsView('test-key'),
    providerFactory: () => provider,
    workerTools: [...buildWorkerToolset({ store: db }), look],
    deliver: (note) => {
      delivered.push(note)
    },
    platform: 'linux',
    timeZone: 'UTC',
    ...(offload === undefined ? {} : { offload }),
  })
  cleanups.push(async () => {
    await manager.stopAll()
    await sleep(20)
    manager.shutdown()
    db.close()
  })
  return { manager, db, delivered, systems }
}

/** Runs one helper to its end: the one notice its creator got, its card, and helpers_status. */
async function endOf(...answers: Step[]) {
  const h = harness(answers)
  const started = await h.manager.delegate([{ label: 'Job', brief: 'Do the job.' }])
  const id = /#([0-9a-f-]{36})/.exec(started)?.[1] ?? ''
  await waitFor(() => h.delivered.length > 0, 8_000)
  await sleep(80)
  expect(h.delivered).toHaveLength(1)
  const card = JSON.parse((await h.db.get('chat_item', id))?.meta ?? '{}') as Record<string, unknown>
  return { ...h, id, note: h.delivered[0] ?? '', card, status: await h.manager.status() }
}

describe('a helper that did not finish never reads as finished', () => {
  it('no outcome and no proof: its creator is told so, with its words intact', async () => {
    const { note, card, status } = await endOf('The page is fixed.')
    expect(note).not.toContain('finished]')
    expect(note).toContain('ended: it did not say whether the job is complete')
    expect(note).toContain('The page is fixed.')
    expect(note).toContain('Do not report it as done')
    expect(card).toMatchObject({ state: 'done', outcome: 'unproven' })
    expect(String(card['summary'])).toMatch(/^Ended: it did not say/)
    expect(status).toContain('[not complete: unproven,')
  })

  it('complete without proof is not complete', async () => {
    const { note, card } = await endOf('All fixed.\n\nOutcome: complete\nProof: it works now')
    expect(note).not.toContain('finished]')
    expect(note).toContain('ended: it says the job is complete, but with no proof')
    expect(card).toMatchObject({ outcome: 'unproven' })
  })

  it('partial: its creator reads that part is left, and what it did', async () => {
    const { note, card, status } = await endOf('Files copied. Phone delivery is incomplete.\n\nOutcome: partial\nLeft: send them to the phone')
    expect(note).not.toContain('finished]')
    expect(note).toContain('ended: only part of the job is done')
    expect(note).toContain('Phone delivery is incomplete.')
    expect(note).toContain('Left: send them to the phone')
    expect(card).toMatchObject({ state: 'done', outcome: 'partial' })
    expect(status).toContain('[not complete: partial,')
  })

  it('blocked: its creator reads that it is blocked, and by what', async () => {
    const { note, card, status } = await endOf('The site wants a code from the phone.\n\nOutcome: blocked\nLeft: the sign-in code')
    expect(note).not.toContain('finished]')
    expect(note).toContain('ended: it is blocked')
    expect(note).toContain('Left: the sign-in code')
    expect(card).toMatchObject({ outcome: 'blocked' })
    expect(status).toContain('[not complete: blocked,')
  })

  it('an empty result is not a result', async () => {
    const { note, card } = await endOf('')
    expect(note).not.toContain('finished]')
    expect(note).toContain('ended: it handed back no result')
    expect(card).toMatchObject({ outcome: 'empty' })
    expect(card['summary']).not.toBe('Done')
  })

  it('complete with proof finishes, as before', async () => {
    const { note, card, status } = await endOf('Fixed.\n\nOutcome: complete\nProof: https://example.com/pull/7')
    expect(note).toMatch(/^\[Helper #[0-9a-f-]+ "Job" finished\]\nFixed\./)
    expect(note).not.toContain('Do not report it as done')
    expect(card).toMatchObject({ state: 'done', outcome: 'complete', endReason: '', summary: 'Fixed.' })
    expect(status).toContain('[done,')
  })

  it('a check counts only from a helper that took a step', async () => {
    const claim = 'Fixed.\n\nOutcome: complete\nProof: check: npm test, 12 passed'
    expect((await endOf(claim)).note).toContain('but with no proof')
    expect((await endOf({ call: 'look' }, claim)).note).toContain('finished]')
  })

  it('sent back for the rest, its next run is judged on its own', async () => {
    const h = await endOf('Half.\n\nOutcome: partial', 'All of it.\n\nOutcome: complete\nProof: commit 1a2b3c4')
    await h.manager.push(h.id, 'Do the rest.')
    await waitFor(() => h.delivered.length > 1, 8_000)
    expect(h.delivered[1]).toContain('finished (after 1 push)]')
    const card = JSON.parse((await h.db.get('chat_item', h.id))?.meta ?? '{}') as Record<string, unknown>
    expect(card).toMatchObject({ outcome: 'complete', endReason: '' })
  })

  it('every helper is told how to end', async () => {
    const { systems } = await endOf('x')
    expect(systems[0]).toContain('Outcome: complete')
    expect(systems[0]).toContain('Proof:')
  })
})

describe("a routine's desk", () => {
  const desk = (h: ReturnType<typeof harness>) => h.manager.runDesk({ routineId: 'r1', name: 'Mail', brief: 'Watch the mail.', deskId: '', profile: '' }, 'New mail.')

  it('reports news and stays quiet without an outcome line', async () => {
    const news = harness(['Thabo needs the quote by Friday.'])
    await desk(news)
    await waitFor(() => news.delivered.length > 0, 8_000)
    expect(news.delivered[0]).toContain('finished]')
    expect(news.systems[0]).not.toContain('Outcome: complete')
    const quiet = harness(['QUIET: nothing new.'])
    expect(await desk(quiet)).toMatchObject({ state: 'done' })
    await sleep(80)
    expect(quiet.delivered).toHaveLength(0)
  })

  it('that hands back nothing says so', async () => {
    const h = harness([''])
    await desk(h)
    await waitFor(() => h.delivered.length > 0, 8_000)
    expect(h.delivered[0]).toContain('ended: it handed back no result')
  })
})

describe('outcomeOf', () => {
  it.each([
    ['Outcome: complete\nProof: https://example.com/x', 'complete'],
    ['**Outcome:** Complete.\n**Proof:** commit `1a2b3c4d`', 'complete'],
    ['Proof: /home/me/out/report.pdf\nOutcome: complete', 'complete'],
    ['Outcome: complete. Proof: apps/desktop/src/main.ts', 'complete'],
    ['Outcome: complete\nProof:\n- C:\\Users\\me\\out.txt', 'complete'],
    ['Outcome: complete\nProof: https://example.com/x\nLeft behind: nothing.\n\nCommitted and pushed.', 'complete'],
    // The last word counts: a helper that quotes another one's ending is judged on its own.
    ['It said:\nOutcome: complete\nProof: https://example.com/x\n\nOutcome: partial', 'partial'],
    ['It said:\nProof: https://example.com/x\n\nMine.\n\nOutcome: complete', 'unproven'],
    ['Outcome: complete, except the phone\nProof: https://example.com/x', 'unproven'],
    ['Outcome: complete | partial | blocked\nProof: https://example.com/x', 'unproven'],
    ['Outcome: complete\nProof: n/a', 'unproven'],
    ['Outcome: complete\nProof: 1000000 rows', 'unproven'],
    ['Outcome: not complete\nProof: https://example.com/x', 'unproven'],
    ['Outcome: partially complete', 'partial'],
    ['  \n ', 'empty'],
  ])('%j is %s', (text, outcome) => {
    expect(outcomeOf(text, true)).toBe(outcome)
  })
})
