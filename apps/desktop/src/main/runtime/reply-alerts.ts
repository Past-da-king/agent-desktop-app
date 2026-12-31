/**
 * A reply to him that another device wrote rings this computer too (8 Dec 2026). The runner's own announcement
 * (runner.announceReply) only fires for a turn this computer ran; with the server holding the main chat, the PC heard
 * every reply arrive and never said a word.
 *
 * What rings: a main-chat agent row that came from another device (DataChange.remote), written for him (its audience
 * flag says foreground, or it is the agent's explicit message to him), fresh (not history from a first sync), with
 * words in it. Never a background row (a reply to a project agent, a helper or the app). A turn that writes several
 * replies in a row rings once, with the newest, after the replies stop arriving for a moment; each row rings at most
 * once however often it syncs again.
 */
import { MAIN_CHAT, type ChatItem, type DataChange } from '@agent/core'

import { helperAnswerOf } from '../../shared/give'
import { replyText } from '../notify'

/** Older than this when first seen, it is history (a first sync, a device back from a week away), not news. */
export const REPLY_FRESH_MS = 10 * 60_000
/** How long the replies of one turn are gathered before the one notification for them goes out. */
export const REPLY_SETTLE_MS = 2_500
/** How many rung row ids are remembered, so a row synced again does not ring again. */
const REMEMBER = 500

export interface ReplyAlertDeps {
  store: { onChange(listener: (change: DataChange) => void): () => void }
  /** Shows it (notify.ts Notifier.replyFinished: only when allowed and the window is not in front of him). */
  alert: (chat: string, body: string, rowId: string, from?: string) => void
  now?: () => number
  settleMs?: number
}

function metaOf(row: ChatItem): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(row.meta)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Is this row a reply written for him in the main chat? Pure. Only the writer's flag decides, never the words. */
export function isReplyToHim(row: ChatItem): boolean {
  if (row.kind !== 'agent' || row.text.trim() === '') return false
  const meta = metaOf(row)
  const chat = typeof meta['chat'] === 'string' && meta['chat'] !== '' ? meta['chat'] : MAIN_CHAT
  if (chat !== MAIN_CHAT) return false
  if (meta['userFacing'] === true) return true
  const visibility = meta['visibility'] ?? row.visibility
  return visibility === 'foreground'
}

export function watchReplies(deps: ReplyAlertDeps): () => void {
  const now = deps.now ?? Date.now
  const settle = deps.settleMs ?? REPLY_SETTLE_MS
  const rung = new Set<string>()
  let pending: ChatItem | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const ring = (): void => {
    timer = null
    const row = pending
    pending = null
    if (row === null || rung.has(row.id)) return
    const body = replyText(row.text)
    if (body === '') return
    rung.add(row.id)
    if (rung.size > REMEMBER) rung.delete(rung.values().next().value as string)
    try {
      deps.alert(MAIN_CHAT, body, row.id)
    } catch {
      // A notification is a nicety; it never takes the app down.
    }
  }

  /** A helper he started himself writes to him: this computer's own helper too, in any chat, each one by itself. */
  const helperSaid = (change: DataChange): boolean => {
    const row = change.row as ChatItem | undefined
    if (change.entity !== 'chat_item' || row === undefined || row.kind !== 'notice' || !row.meta.includes('"helperAnswer"')) return false
    const meta = metaOf(row)
    const answer = helperAnswerOf(meta)
    if (answer === null || rung.has(row.id) || now() - row.createdAt > REPLY_FRESH_MS) return true
    rung.add(row.id)
    const chat = typeof meta['chat'] === 'string' && meta['chat'] !== '' ? meta['chat'] : MAIN_CHAT
    try {
      deps.alert(chat, replyText(row.text), row.id, answer.name)
    } catch {
      // As below.
    }
    return true
  }

  const take = (change: DataChange): void => {
    if (helperSaid(change)) return
    if (change.entity !== 'chat_item' || change.remote !== true || change.row === undefined) return
    const row = change.row as ChatItem
    if (rung.has(row.id) || !isReplyToHim(row)) return
    if (now() - row.createdAt > REPLY_FRESH_MS) return
    // The newest reply of the turn is the one the shade shows.
    if (pending === null || row.createdAt >= pending.createdAt) pending = row
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(ring, settle)
    timer.unref?.()
  }

  const off = deps.store.onChange((change) => {
    // A sync of many rows arrives as one change holding the rest.
    if (change.batch !== undefined) for (const each of change.batch) take(each)
    else take(change)
  })
  return () => {
    off()
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
}
