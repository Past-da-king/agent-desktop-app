/**
 * Which of the window's chat rows the chat view listens to. A helper at work writes a row per step into the chat that
 * started it; those steps are drawn inside the helper's own card (the side panel), never in the conversation, so the
 * conversation must not be worked out again for each of them. The view takes two selections: the conversation's rows
 * (everything of the chat but helper steps) and, only when the chat shows a side run, the helper steps. Rows that did
 * not change keep their identity in the store (lib/patch.ts), so a shallow compare of a selection says whether the
 * view has anything new to draw. Pure, so the view and the test share one definition.
 */
import { MAIN_CHAT, type ChatItem } from '@agent/core'

import { inheritsTurnAudience, isBackgroundRow } from '../../shared/sender'

import { chatOf } from './chats'
import { isHelperActivity } from './helpers'

/**
 * The rows of one chat that the conversation is made of: all of them but the steps helpers took, and but the background
 * rows (5 Dec 2026: a project chat's turn, a helper's result, a routine or a desk). A background row is kept, given to
 * the model and synced exactly as before; it is simply not part of the conversation until the person asks for it
 * (Settings > Show background agent messages, or the one quiet line under them).
 */
export function threadRowsOf(all: readonly ChatItem[], chat: string): ChatItem[] {
  return splitThreadRows(all, chat).foreground
}

/**
 * The background rows of one chat, oldest first: kept out of the conversation, counted by its one quiet line.
 * The chat view takes both lists from `splitThreadRows` in one pass; this is for everyone else.
 */
export function backgroundRowsOf(all: readonly ChatItem[], chat: string): ChatItem[] {
  return splitThreadRows(all, chat).background
}

/**
 * Both lists the chat view needs in ONE pass over the rows: his conversation and the background of it. Two separate
 * filters would walk (and read the meta of) the whole main chat twice on every change, and the real store's main chat
 * holds 152,000 rows; the same objects come back until a row of this chat changes, so `pairSelector` can cache the pair.
 */
export function splitThreadRows(all: readonly ChatItem[], chat: string): { foreground: ChatItem[]; background: ChatItem[] } {
  const foreground: ChatItem[] = []
  const background: ChatItem[] = []
  let backgroundTurn = false
  for (const item of all) {
    if (chatOf(item) !== chat || isHelperActivity(item)) continue
    // Rows with no flag of their own (older ones) take the audience of their model turn: the latest input above them,
    // including another agent's note delivered into a running session. Replies and the steps the agent took while it
    // answered another agent (shared/sender.ts inheritsTurnAudience). Never classify reply wording.
    const meta = chat === MAIN_CHAT ? readMeta(item) : {}
    if (chat === MAIN_CHAT && item.kind === 'user') backgroundTurn = isBackgroundRow(item)
    if (chat === MAIN_CHAT && item.kind === 'agent' && item.text.trim() === '') continue
    const inherited = chat === MAIN_CHAT && backgroundTurn && inheritsTurnAudience(item.kind, meta)
    if (isBackgroundRow(item) && meta['userFacing'] !== true || inherited) background.push(item)
    else foreground.push(item)
  }
  return { foreground, background }
}

const META = new WeakMap<ChatItem, Record<string, unknown>>()
function readMeta(item: ChatItem): Record<string, unknown> {
  const known = META.get(item)
  if (known !== undefined) return known
  let meta: Record<string, unknown> = {}
  try {
    const value: unknown = JSON.parse(item.meta)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) meta = value as Record<string, unknown>
  } catch { /* A damaged row still permits sender-envelope recovery. */ }
  META.set(item, meta)
  return meta
}

/**
 * Where the collapsed line goes: after the last drawn message that came before the newest background row (null = above
 * them all), so it sits where the rows were left out rather than pinned to the bottom of the chat. Pure.
 */
export function backgroundLineAfter(drawn: readonly { id: string; createdAt: number }[], background: readonly { createdAt: number }[]): string | null {
  const newest = background.reduce((top, row) => (row.createdAt > top ? row.createdAt : top), Number.NEGATIVE_INFINITY)
  if (!Number.isFinite(newest)) return null
  let after: string | null = null
  for (const row of drawn) {
    if (row.createdAt > newest) break
    after = row.id
  }
  return after
}

/** "1 background update" / "6 background updates": the line's label, one wording for every count. */
export function backgroundLineLabel(count: number): string {
  return `${count} background update${count === 1 ? '' : 's'}`
}

/** The steps helpers took in one chat (drawn inside a side run's block). */
export function helperStepRowsOf(all: readonly ChatItem[], chat: string): ChatItem[] {
  return all.filter((item) => chatOf(item) === chat && isHelperActivity(item))
}

/** Both selections back in the store's order (oldest first). */
export function mergeRows(thread: ChatItem[], steps: readonly ChatItem[]): ChatItem[] {
  if (steps.length === 0) return thread
  return [...thread, ...steps].sort((a, b) => a.createdAt - b.createdAt)
}

/** A selection worked out once per list: the store hands the same list back until a chat row changes. */
export function rowsSelector(pick: (all: readonly ChatItem[], chat: string) => ChatItem[]): (all: readonly ChatItem[], chat: string) => ChatItem[] {
  let lastAll: readonly ChatItem[] | null = null
  let lastChat = ''
  let lastOut: ChatItem[] = []
  return (all, chat) => {
    if (all === lastAll && chat === lastChat) return lastOut
    lastAll = all
    lastChat = chat
    lastOut = pick(all, chat)
    return lastOut
  }
}

/**
 * What a step shows as. A step still marked running while its chat is neither working nor waiting on the person was
 * cut off (the run died, the app closed): it is "interrupted", not spinning for ever. A step waiting on an approval
 * or a question keeps running, because the chat is waiting then.
 */
export function shownStepStatus(status: string, chatIdle: boolean): string {
  return status === 'running' && chatIdle ? 'interrupted' : status
}

/** A chat is idle when its run state is known, nothing runs in it or alongside it, and no card waits. */
export function chatIsIdle(run: { known: boolean; running: boolean; alongside: number; waiting: number }): boolean {
  return run.known && !run.running && run.alongside === 0 && run.waiting === 0
}

/** `rowsSelector` for a picker that answers two lists: same caching, one entry per (rows, chat). */
export function pairSelector(pick: (all: readonly ChatItem[], chat: string) => { foreground: ChatItem[]; background: ChatItem[] }): (
  all: readonly ChatItem[],
  chat: string,
) => { foreground: ChatItem[]; background: ChatItem[] } {
  let lastAll: readonly ChatItem[] | null = null
  let lastChat = ''
  let lastOut: { foreground: ChatItem[]; background: ChatItem[] } = { foreground: [], background: [] }
  return (all, chat) => {
    if (all === lastAll && chat === lastChat) return lastOut
    lastAll = all
    lastChat = chat
    lastOut = pick(all, chat)
    return lastOut
  }
}
