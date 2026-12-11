import { needsHim } from '../../shared/card-state'
import type { ChatItem } from '@agent/core'

import { metaOf } from './meta'

/**
 * What to tell the person when a card answer did not go through. A card someone else settled first (the other
 * device, a second tap) refuses with "already decided: approve by <device>": shown as it is, because the card
 * already shows what proceeded. Anything else is the plain "try again".
 */
export function cardFailText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  // A card settled before this press, or one that stopped standing (the run ended, it was replaced): the reason the
  // app gives is shown as it is, never a bare "did not go through" (11 Dec 2026).
  const found = /already (?:decided|answered|closed): [^\n]{1,200}|no longer waiting: [^\n]{1,200}/i.exec(text)
  if (found === null) return 'That did not go through. Try again.'
  const said = found[0].replace(/\s+(Nothing was done\.)$/i, '').trim().replace(/\.+$/, '')
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}.`
}

export function isOpenCard(item: ChatItem): boolean {
  return needsHim(item)
}

/** Cards that need the person. `forChat` leaves out cards the mock marks as belonging to Home. */
export function openCards(items: ChatItem[], forChat = false): ChatItem[] {
  return items
    .filter(isOpenCard)
    .filter((item) => !forChat || metaOf(item)['context'] !== 'home')
    .sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * The rows the main process says are waiting. A card that was answered or decided since is left out,
 * even if the last `chat.state()` reading is a moment old.
 */
export function cardsForIds(items: ChatItem[], ids: string[], forChat = false): ChatItem[] {
  const waiting = new Set(ids)
  return items
    .filter((item) => waiting.has(item.id) && isOpenCard(item))
    .filter((item) => !forChat || metaOf(item)['context'] !== 'home')
    .sort((a, b) => a.createdAt - b.createdAt)
}
