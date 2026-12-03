/**
 * A card that needs him alerts the computer he is on, whichever computer raised it, and its alert goes away on every
 * device once it is answered or closed (3 Dec 2026). Cards replicate as chat rows; only this computer's own runs used
 * to notify, so a card from the server or a helper could sit unseen.
 */
import type { ChatItem, DataChange } from '@agent/core'

import { isCardRow, metaOfCard, needsHim } from '../../shared/card-state'

/** Older than this when first seen, it is history (a first sync), not a new ask. */
const FRESH_MS = 30 * 60_000

export interface CardAlertDeps {
  store: { onChange(listener: (change: DataChange) => void): () => void }
  /** Shows it (once per card; the notifier drops repeats). */
  alert: (itemId: string, title: string, body: string) => void
  /** Takes it away. */
  settle: (itemId: string) => void
  now?: () => number
}

export function watchCards(deps: CardAlertDeps): () => void {
  const now = deps.now ?? Date.now
  return deps.store.onChange((change) => {
    if (change.entity !== 'chat_item') return
    if (change.row === undefined) {
      if (change.deleted === true && change.id !== undefined) deps.settle(change.id)
      return
    }
    const row = change.row as ChatItem
    if (!isCardRow(row)) return
    if (!needsHim(row)) {
      deps.settle(row.id)
      return
    }
    const meta = metaOfCard(row)
    const escalated = typeof meta['escalatedAt'] === 'number' ? meta['escalatedAt'] : 0
    if (now() - Math.max(row.createdAt, escalated) > FRESH_MS) return
    const body = (typeof meta['summary'] === 'string' && meta['summary'] !== '' ? meta['summary'] : row.text).slice(0, 220)
    deps.alert(row.id, row.kind === 'approval' ? 'Approve?' : 'Your agent has a question', body)
  })
}
