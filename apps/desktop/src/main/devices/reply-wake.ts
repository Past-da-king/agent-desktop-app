/**
 * Reply wakes (8 Dec 2026). The phone learned of a reply only from live data events, and off screen on mobile data
 * its link pauses (LinkKeepAlive): a reply written then reached it when he next opened the app. The always-on wake
 * channel stays open in the background but heard only alarms. Now every reply of the main agent TO HIM (the main
 * chat, an agent row in the foreground) is also sent as `wakeups.reply` to the phones linked here, wake channels
 * included, once per row; and `wakeups.replies` answers the recent ones, so a wake channel that was down when one
 * was written catches up when it comes back. Background rows (helper reports, routines), project chats and helper
 * steps never wake him.
 */
import type { DataChange } from '@agent/core'

import { chatOfRow, isHelperStep } from '../../shared/device-feed'
import { rowVisibility } from '../../shared/sender'

export const REPLY_WAKE_EVENT = 'wakeups.reply'
export const REPLY_WAKE_LIST = 'wakeups.replies'
/** A reply older than this (one that arrives late from another computer's sync) no longer wakes the phone. */
export const REPLY_WAKE_MAX_AGE_MS = 2 * 3_600_000
/** The words a wake carries: enough for the notification, never the whole reply. */
export const REPLY_WAKE_TEXT = 300
/** Row ids already sent, so an edit of the same row never wakes twice. */
const REMEMBERED = 1_000
/** At most this many recent replies are answered to `wakeups.replies`. */
const LIST_MAX = 20

/** What a phone hears: the reply row's id, its chat ('main'), its first words and when it was written. */
export interface ReplyWake {
  id: string
  chat: 'main'
  text: string
  at: number
}

interface RowLike {
  id?: unknown
  kind?: unknown
  text?: unknown
  meta?: unknown
  createdAt?: unknown
}

/** The wake for one chat row, or null when it is not a reply to him or too old. Pure, for tests. */
export function replyWakeOf(row: RowLike, now: number): ReplyWake | null {
  if (row.kind !== 'agent' || typeof row.id !== 'string' || row.id === '') return null
  const text = typeof row.text === 'string' ? row.text.trim() : ''
  if (text === '') return null
  const meta = typeof row.meta === 'string' ? row.meta : '{}'
  if (chatOfRow({ meta }) !== 'main' || isHelperStep({ kind: row.kind, meta })) return null
  if (helperOf(meta) !== '') return null
  if (rowVisibility({ text, meta }) !== 'foreground') return null
  const at = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : now
  if (now - at > REPLY_WAKE_MAX_AGE_MS) return null
  return { id: row.id, chat: 'main', text: text.slice(0, REPLY_WAKE_TEXT), at }
}

function helperOf(meta: string): string {
  try {
    const helper = (JSON.parse(meta) as { helper?: unknown }).helper
    return typeof helper === 'string' ? helper : helper === undefined || helper === null || helper === 0 ? '' : String(helper)
  } catch {
    return ''
  }
}

export interface ReplyWakeDeps {
  store: {
    onChange(listener: (change: DataChange) => void): () => void
    listWhere?(entity: 'chat_item', where: { chat: string; kind: string; newestFirst: boolean; limit: number }): Promise<RowLike[]>
  }
  host: {
    /** Sends an event to every phone linked here, its wake channel included. */
    emitToPhones(name: string, payload: unknown): void
    addRpc(name: string, method: (deviceId: string, args: unknown[]) => Promise<unknown>): void
  }
  now?: () => number
}

export function startReplyWake(deps: ReplyWakeDeps): () => void {
  const now = deps.now ?? Date.now
  const sent = new Set<string>()
  const remember = (id: string): void => {
    sent.add(id)
    if (sent.size > REMEMBERED) sent.delete(sent.values().next().value as string)
  }
  const consider = (change: DataChange): void => {
    if (change.entity !== 'chat_item' || change.row === undefined) return
    const wake = replyWakeOf(change.row as RowLike, now())
    if (wake === null || sent.has(wake.id)) return
    remember(wake.id)
    deps.host.emitToPhones(REPLY_WAKE_EVENT, wake)
  }
  const off = deps.store.onChange((change) => {
    // A sync page of many rows comes as one reset with its batch (db.ts announce): a reply can be inside it.
    if (change.batch !== undefined) for (const each of change.batch) consider(each)
    else consider(change)
  })
  // A wake channel that comes back asks what it missed: the recent replies after the newest one it has.
  deps.host.addRpc(REPLY_WAKE_LIST, async (_deviceId, args) => {
    const after = typeof args[0] === 'number' && Number.isFinite(args[0]) ? args[0] : 0
    if (deps.store.listWhere === undefined) return { replies: [] }
    const rows = await deps.store.listWhere('chat_item', { chat: 'main', kind: 'agent', newestFirst: true, limit: LIST_MAX * 2 })
    const at = now()
    const replies = rows
      .map((row) => replyWakeOf(row, at))
      .filter((wake): wake is ReplyWake => wake !== null && wake.at > after)
      .slice(0, LIST_MAX)
      .reverse()
    return { replies }
  })
  return off
}
