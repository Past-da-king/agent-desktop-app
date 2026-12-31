/** "Give to a helper" in the window: one click is one give, tried again under the same id, and a model that cannot run opens the list. */
import type { AiPick, ChatItem, GiveChoices, GiveInput, GiveResult } from '@agent/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

let given: GiveInput[] = []
let answer: (input: GiveInput) => Promise<GiveResult>
let choices: (chat: string) => Promise<GiveChoices>
let picks: Array<AiPick | null> = []

vi.mock('../src/renderer/bridge', () => ({
  agent: {
    helpers: {
      give: (input: GiveInput) => {
        given.push(input)
        return answer(input)
      },
      choices: (chat: string) => choices(chat),
      setDefault: async (pick: AiPick | null) => {
        picks.push(pick)
        return { models: [one], default: pick, lost: '' }
      },
    },
  },
}))

import { canBeDefault, notKept, readGiving, useGive } from '../src/renderer/state/useGive'

const one = { account: 'a1', model: 'alpha', name: 'Account a1 · alpha', ready: true, why: '' }
const message = { id: 'm1', kind: 'user', text: 'Look into this', createdAt: 1, meta: '{}' } as ChatItem

beforeEach(() => {
  given = []
  picks = []
  answer = async () => ({ accepted: true })
  choices = async () => ({ models: [one], default: null, lost: '' })
  useGive.setState({ chat: 'main', general: null, choices: null, giving: [] })
})

describe('giving', () => {
  it('sends which message and which model, never the words', async () => {
    expect(await useGive.getState().give(message, one)).toBe('')
    expect(given).toHaveLength(1)
    expect(given[0]).toMatchObject({ source: 'm1', account: 'a1', model: 'alpha' })
    expect(given[0]?.giveId).toMatch(/^give-[A-Za-z0-9_-]{8,56}$/)
    expect(JSON.stringify(given[0])).not.toContain('Look into')
    expect(useGive.getState().giving).toEqual([])
  })

  it('a double click is one give', async () => {
    await Promise.all([useGive.getState().give(message, one), useGive.getState().give(message, one)])
    expect(given).toHaveLength(1)
  })

  it('a lost answer is tried again under the same id', async () => {
    answer = async () => Promise.reject(new Error('Lost the connection to your computer.'))
    await useGive.getState().give(message, one)
    const kept = useGive.getState().giving[0]
    expect(kept).toMatchObject({ source: 'm1', state: 'failed', why: 'Lost the connection to your computer.' })
    answer = async () => ({ accepted: true, duplicate: true })
    await useGive.getState().retry(kept?.id ?? '')
    expect(given.map((each) => each.giveId)).toEqual([kept?.id, kept?.id])
    expect(useGive.getState().giving).toEqual([])
  })

  it('an old frame is said again at once, and a model that cannot run asks him to pick', async () => {
    answer = async (input) => (input.fresh === true ? { accepted: true } : { accepted: false, stale: true })
    await useGive.getState().give(message, one)
    expect(given.map((each) => each.fresh === true)).toEqual([false, true])
    answer = async () => ({ accepted: false, choose: true, message: 'It is signed out.' })
    expect(await useGive.getState().give(message, one)).toBe('It is signed out.')
    expect(useGive.getState().giving).toEqual([])
  })
})

describe('the models and the default', () => {
  it('a computer without this shows nothing', async () => {
    choices = async () => Promise.reject(new Error('helpers.choices is not available on this device'))
    await useGive.getState().load('main')
    expect(useGive.getState().choices).toBeNull()
  })

  it('sets and clears the default on the computer, and shows what it says back', async () => {
    await useGive.getState().setDefault({ account: 'a1', model: 'alpha' })
    expect(useGive.getState().choices?.default).toEqual({ account: 'a1', model: 'alpha' })
    await useGive.getState().setDefault(null)
    expect(useGive.getState().choices?.default).toBeNull()
    expect(picks).toEqual([{ account: 'a1', model: 'alpha' }, null])
  })
})

describe("a project's own model", () => {
  const own = { account: 'p9', model: 'omega', name: 'Project account · omega', ready: true, why: '' }
  beforeEach(() => {
    choices = async (chat) => ({ models: chat === 'main' ? [one] : [own, one], default: null, lost: '' })
  })

  it('is in the list, but only a general model can be the default', async () => {
    await useGive.getState().load('project-1')
    const { choices: list, general } = useGive.getState()
    expect(list?.models.map((each) => [each.model, canBeDefault(general, each)])).toEqual([['omega', false], ['alpha', true]])
  })

  it('does not offer a default while the general roster is unknown', async () => {
    choices = async (chat) => {
      if (chat === 'main') throw new Error('Roster temporarily unavailable')
      return { models: [own, one], default: null, lost: '' }
    }
    await useGive.getState().load('project-1')
    const { choices: list, general } = useGive.getState()
    expect(list?.models).toHaveLength(2)
    expect(list?.models.every((entry) => !canBeDefault(general, entry))).toBe(true)
  })

  it('stays in the open list when he sets a default', async () => {
    await useGive.getState().load('project-1')
    await useGive.getState().setDefault({ account: 'a1', model: 'alpha' })
    expect(useGive.getState().choices).toEqual({ models: [own, one], default: { account: 'a1', model: 'alpha' }, lost: '' })
  })

  it('a refusal is said in the computer\'s own words', () => {
    expect(notKept(new Error("Error invoking remote method 'agent:helpers.setDefault': Error: That is not one of your helper models."))).toBe('That is not one of your helper models.')
    expect(notKept(new Error(''))).toBe('That did not save. Try again.')
  })
})

it('one the window closed on is carried on for ten minutes, then it is his to try again; junk is ignored', () => {
  const kept = { id: 'give-abcdefgh', source: 'm1', account: 'a1', model: 'alpha', name: 'n', at: 1000, state: 'waiting', why: '' }
  expect(readGiving(JSON.stringify([kept, { id: 'x' }, null]), 2000)).toEqual([kept])
  expect(readGiving(JSON.stringify([kept]), 1000 + 11 * 60_000)[0]?.state).toBe('failed')
  expect(readGiving('nope', 0)).toEqual([])
})
