/**
 * "Give to a helper" in this window: his helper models and his default, asked of the computer (main/runtime/give.ts),
 * and the gives that have not landed yet. Once one has, its helper's own card says so, on every device.
 */
import { MAIN_CHAT, type AiPick, type ChatItem, type GiveChoices, type GiveModel } from '@agent/core'
import { create } from 'zustand'

import { agent } from '../bridge'

const KEY = 'agent.give'
/** A give the window closed on goes out when he sees it again, but only while it is still what he just did. */
const RESUME_MS = 10 * 60_000
const WAIT_MS = 1_500
const WAIT_TRIES = 8

/** One give on its way. Its words are never kept: only which message, and to what. */
export interface Giving {
  /** The helper's id: it can only ever start once. */
  id: string
  source: string
  account: string
  model: string
  name: string
  at: number
  state: 'waiting' | 'failed'
  why: string
}

export function readGiving(raw: string | null, now: number): Giving[] {
  try {
    const list = JSON.parse(raw ?? '[]') as unknown
    return (Array.isArray(list) ? list : []).flatMap((value: unknown): Giving[] => {
      const row = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
      const text = (key: string): string => (typeof row[key] === 'string' ? row[key] : '')
      if (!/^give-/.test(text('id')) || text('source') === '' || text('account') === '') return []
      const at = typeof row['at'] === 'number' ? row['at'] : 0
      const waiting = row['state'] === 'waiting' && now - at < RESUME_MS
      return [{ id: text('id'), source: text('source'), account: text('account'), model: text('model'), name: text('name'), at, state: waiting ? 'waiting' : 'failed', why: waiting ? '' : text('why') || 'The app closed before it went.' }]
    })
  } catch {
    return []
  }
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/** A project's own model runs his message, but the computer keeps only one of his general helper models as the default. */
export const canBeDefault = (general: AiPick[] | null, model: AiPick): boolean => general === null || general.some((each) => each.account === model.account && each.model === model.model)

/** Why a default was not kept: the computer's own words when it gave any. */
export function notKept(cause: unknown): string {
  const why = cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : ''
  return why === '' ? 'That did not save. Try again.' : why
}

interface GiveState {
  /** The chat the list is for. */
  chat: string
  /** What the computer takes as the default, or null while that is not known. */
  general: AiPick[] | null
  /** Null: this computer cannot take one (an older version), so nothing about it shows. */
  choices: GiveChoices | null
  giving: Giving[]
  load: (chat: string) => Promise<void>
  /** He tapped. A message back: that model cannot run, so the list opens with it. */
  give: (item: ChatItem, model: Pick<GiveModel, 'account' | 'model' | 'name'>) => Promise<string>
  retry: (id: string) => Promise<string>
  setDefault: (pick: AiPick | null) => Promise<void>
}

const going = new Set<string>()
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const useGive = create<GiveState>((set, get) => {
  const keep = (giving: Giving[]): void => {
    set({ giving })
    try {
      storage()?.setItem(KEY, JSON.stringify(giving))
    } catch {
      // Storage refused: it lasts until the window closes.
    }
  }
  const change = (id: string, next: Partial<Giving>): void => keep(get().giving.map((each) => (each.id === id ? { ...each, ...next } : each)))
  const drop = (id: string): void => keep(get().giving.filter((each) => each.id !== id))

  const deliver = async (one: Giving): Promise<string> => {
    if (going.has(one.id)) return ''
    going.add(one.id)
    try {
      const input = { giveId: one.id, source: one.source, account: one.account, model: one.model }
      for (let tries = 1; ; tries += 1) {
        let result = await agent.helpers.give({ ...input, sentAt: Date.now() })
        if (result.stale === true) result = await agent.helpers.give({ ...input, sentAt: Date.now(), fresh: true })
        if (result.accepted) {
          drop(one.id)
          return ''
        }
        if (result.choose === true) {
          drop(one.id)
          return result.message ?? 'That model cannot run. Pick another.'
        }
        if (result.wait !== true || tries >= WAIT_TRIES) throw new Error(result.message ?? 'It was not taken.')
        await pause(WAIT_MS)
      }
    } catch (error) {
      change(one.id, { state: 'failed', why: error instanceof Error && error.message !== '' ? error.message : 'It did not go through.' })
      return ''
    } finally {
      going.delete(one.id)
    }
  }

  return {
    chat: MAIN_CHAT,
    general: null,
    choices: null,
    giving: readGiving(storage()?.getItem(KEY) ?? null, Date.now()),
    load: async (chat) => {
      set({ chat })
      try {
        const main = chat === MAIN_CHAT ? null : agent.helpers.choices(MAIN_CHAT).catch(() => null)
        const choices = await agent.helpers.choices(chat)
        const general = main === null ? choices : await main
        if (get().chat === chat) set({ choices, general: general?.models ?? null })
      } catch {
        if (get().chat === chat) set({ choices: null, general: null })
      }
    },
    give: async (item, model) => {
      // A double click is one wish.
      if (get().giving.some((each) => each.source === item.id && each.state === 'waiting')) return ''
      const one: Giving = { id: `give-${crypto.randomUUID()}`, source: item.id, account: model.account, model: model.model, name: model.name, at: Date.now(), state: 'waiting', why: '' }
      keep([...get().giving.filter((each) => each.source !== item.id), one])
      return deliver(one)
    },
    retry: async (id) => {
      const one = get().giving.find((each) => each.id === id)
      if (one === undefined) return ''
      if (one.state === 'failed') change(id, { state: 'waiting', why: '' })
      return deliver(one)
    },
    setDefault: async (pick) => {
      const next = await agent.helpers.setDefault(pick)
      // It answers with the general list: a project's own models stay in the list he has open.
      set(({ chat, choices }) => ({ general: next.models, choices: chat === MAIN_CHAT || choices === null ? next : { ...choices, default: next.default, lost: next.lost } }))
    },
  }
})
