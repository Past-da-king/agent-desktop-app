/**
 * The reads a linked phone makes in small pieces (data use, 28 Oct 2026): a first list of just the newest messages,
 * and "what changed after seq N". The decisions about which rows a phone keeps are in shared/device-feed.ts.
 */
import type { ChatItem, DataChange, EntityName } from '@agent/core'

import { parsePrefs, shapeChange, trimHelperRow, type DevicePrefs } from '../../shared/device-feed'
import { DEVICE_MAX_ROWS, isOpenCard } from '../../shared/device-list'
import { lightRow } from '../../shared/light-row'
import { checkPage, pageBounds } from '../list-limits'
import type { Store } from '../db'

/** The phone's own view of a list: `{ v: 2, limit }` for the newest messages and open cards of the main chat. */
export interface PhoneListOpts {
  v: number
  /** Maximum rows including open cards. Explicit offset pages contain only the ordered stream. */
  limit?: number
  offset?: number
  /** Answer `{ seq, rows, more }` instead of a bare array, with the change-log seq the list was read at. */
  withSeq?: boolean
}

export function isPhoneListOpts(raw: unknown): raw is PhoneListOpts {
  return typeof raw === 'object' && raw !== null && typeof (raw as { v?: unknown }).v === 'number' && (raw as { v: number }).v >= 2
}

const V2: DevicePrefs = parsePrefs({ v: 2 })

/**
 * How many change-log entries a one-shot catch-up (an older phone's data.since(seq)) looks through before it gives up
 * and tells the phone to read afresh. It was 3,000, which on this server is under eight hours (8 Dec 2026: the log
 * gains ~11,000 entries a day, ~55,000 in three busy days), so every night away ended in a reset and a hole in the
 * chat. Of those entries about one in seven is a row a phone keeps, so a day is ~1,600 rows (~3 MB before trimming).
 */
export const SINCE_MAX_ENTRIES = 60_000
/** And how many kept changes a one-shot answer carries at most before a reset is cheaper. */
export const SINCE_MAX_KEPT = 4_000
/** A paged catch-up (data.since(seq, { page: true })): kept changes per answer by default, and at most. */
export const SINCE_PAGE_KEPT = 300
export const SINCE_PAGE_KEPT_MAX = 1_000
/** Entries one paged answer looks through before it answers with what it has (and `more`), so no call holds the node. */
export const SINCE_PAGE_SCAN = 20_000
/** A gap wider than this many log entries is read afresh even when paged: a reset is cheaper than that many pages. */
export const SINCE_PAGED_RESET = 400_000
const SINCE_PAGE = 500

type PhoneStore = Pick<Store, 'logSeq' | 'changesAfter' | 'phoneChatPage'> & { logEntriesAfter?(seq: number): number }

export async function listForPhone(store: PhoneStore & Pick<Store, 'listPage'>, entity: EntityName, opts: PhoneListOpts): Promise<unknown> {
  const seq = store.logSeq()
  const { limit, offset } = pageBounds(opts, entity === 'chat_item' ? 20 : undefined)
  let rows: unknown[]
  let more = false
  if (entity === 'chat_item') {
    const page = await store.phoneChatPage(undefined, limit, undefined, offset)
    const have = new Set(page.rows.map((row) => row.id))
    const waiting: ChatItem[] = []
    // Include older open cards in the first page budget. Never pull the entire history of closed cards.
    if (opts.offset === undefined) {
      for (const kind of ['question', 'approval']) {
        const cards = await store.listPage('chat_item', { kind, newestFirst: true, limit: DEVICE_MAX_ROWS })
        waiting.push(...cards.filter((row) => !have.has(row.id) && isOpenCard(row)))
      }
    }
    const count = Math.min(waiting.length, limit - (page.rows.length ? 1 : 0))
    const all = [...page.rows.slice(-(limit - count)), ...waiting.slice(0, count)]
    more = page.more || page.rows.length + waiting.length > all.length
    all.sort((a, b) => a.createdAt - b.createdAt)
    rows = all.map((row) => trimHelperRow(lightRow('chat_item', row)))
  } else {
    const page = await store.listPage(entity, { limit, offset, newestFirst: true })
    more = opts.withSeq === true && page.length === limit && (await store.listPage(entity, { limit: 1, offset: offset + limit, newestFirst: true })).length > 0
    rows = page.reverse().filter((row) => shapeChange({ entity, row } as DataChange, V2) !== null).map((row) => lightRow(entity, row))
  }
  checkPage(rows)
  return opts.withSeq === true ? { seq, rows, more } : rows
}

export interface SinceAnswer {
  /** Read afresh: the phone's seq is not one this computer knows, or too much changed to send as a delta. */
  reset?: true
  /** The seq the phone holds after applying `changes` (every change at or below it is in them or was sent before). */
  seq: number
  changes?: DataChange[]
  /** Paged only: more changes wait after `seq`; ask again from it. */
  more?: boolean
}

/** How a phone asks: data.since(seq) as before (one answer or a reset), or data.since(seq, { page: true, limit }). */
export interface SinceOpts {
  page?: boolean
  limit?: number
}

export function sinceOpts(raw: unknown): SinceOpts {
  if (typeof raw !== 'object' || raw === null) return {}
  const o = raw as Record<string, unknown>
  return { page: o['page'] === true, ...(typeof o['limit'] === 'number' && Number.isFinite(o['limit']) ? { limit: o['limit'] } : {}) }
}

/**
 * The changes a phone missed after `since`, shaped for it. Gap-free: the answer's `seq` is the last log entry looked
 * at, so every entry at or below it is in `changes` or was not one a phone keeps. A one-shot ask (an older phone)
 * answers it all or a reset; a paged ask answers up to `limit` kept changes with `more`, and resets only for a seq this
 * computer does not know or a gap of SINCE_PAGED_RESET entries. Yields between pages of the log.
 */
export async function changesForPhone(store: PhoneStore, since: number, opts: SinceOpts = {}): Promise<SinceAnswer> {
  const now = store.logSeq()
  if (!Number.isFinite(since) || since < 0 || since > now) return { reset: true, seq: now }
  const paged = opts.page === true
  const keptMax = paged ? Math.max(1, Math.min(SINCE_PAGE_KEPT_MAX, Math.floor(opts.limit ?? SINCE_PAGE_KEPT))) : SINCE_MAX_KEPT
  const scanMax = paged ? SINCE_PAGE_SCAN : SINCE_MAX_ENTRIES
  if (paged && store.logEntriesAfter !== undefined && store.logEntriesAfter(Math.floor(since)) > SINCE_PAGED_RESET) return { reset: true, seq: now }
  const out: DataChange[] = []
  let cursor = Math.floor(since)
  let entries = 0
  for (;;) {
    const page = store.changesAfter(cursor, SINCE_PAGE)
    // Nothing more, or a batch is open (its changes reach the phone live when it ends).
    if (page.cursor === cursor) return { seq: cursor, changes: out, ...(paged ? { more: false } : {}) }
    entries += page.changes.length
    for (const change of page.changes) {
      const entity = change.entity as EntityName
      const shaped = shapeChange(
        change.deleted ? ({ entity, id: change.id, deleted: true } as DataChange) : ({ entity, row: { id: change.id, ...(change.payload as object) } } as DataChange),
        V2,
      )
      if (shaped !== null) {
        if (out.length >= keptMax) {
          // Full: stop right before this change, so the next ask starts with it.
          if (!paged) return { reset: true, seq: now }
          return { seq: cursor, changes: out, more: true }
        }
        out.push(shaped.row === undefined ? shaped : ({ ...shaped, row: lightRow(entity, shaped.row) } as DataChange))
      }
      cursor = change.seq ?? cursor
    }
    // Entries past the last change of the page were not ones a phone could use (an unknown kind): passed over too.
    cursor = page.cursor
    if (entries >= scanMax) {
      if (!paged) return { reset: true, seq: now }
      return { seq: cursor, changes: out, more: cursor < store.logSeq() }
    }
    if (page.changes.length < SINCE_PAGE && cursor >= now) return { seq: cursor, changes: out, ...(paged ? { more: false } : {}) }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}
