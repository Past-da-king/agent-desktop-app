/**
 * A pause or stop decision reaches every device at once (3 Dec 2026). The decision is a standing instruction row
 * (prompt_rules pause), so it already replicates and sits in every prompt; this tells the work that is running on
 * THIS computer the moment the row arrives, wherever it was made. Resuming (the row removed) is told the same way.
 */
import type { DataChange, PromptRuleRow } from '@agent/core'

import { holdTopic, isHold } from '../../shared/prompt-rules'

/** A change older than this is history (a first sync, a restart), not news. */
const FRESH_MS = 15 * 60_000

export interface HoldDeps {
  store: { onChange(listener: (change: DataChange) => void): () => void }
  /** Helpers running on this computer. */
  helpers: () => string[]
  steer: (helper: string, text: string) => Promise<unknown>
  /** Chats with a turn running on this computer. */
  chats: () => string[]
  deliver: (text: string, chat: string) => Promise<unknown>
  now?: () => number
}

export function holdNote(row: PromptRuleRow): string {
  const topic = holdTopic(row.text)
  return row.status === 'removed'
    ? `[Decision by Ayanda] The pause on "${topic}" is lifted. Work on it may resume when he asks.`
    : `[Decision by Ayanda] PAUSED: ${topic}. If any of your work is on it, stop it now, start and resume nothing for it, and say in one line where you stopped. Other work carries on.`
}

export function watchHolds(deps: HoldDeps): () => void {
  const now = deps.now ?? Date.now
  const told = new Set<string>()
  return deps.store.onChange((change) => {
    if (change.entity !== 'prompt_rule' || change.row === undefined) return
    const row = change.row as PromptRuleRow
    if (typeof row.text !== 'string' || !isHold(row.text) || now() - row.updatedAt > FRESH_MS) return
    const key = `${row.id}:${row.status}:${row.updatedAt}`
    if (told.has(key)) return
    told.add(key)
    const note = holdNote(row)
    for (const id of deps.helpers()) void deps.steer(id, note).catch(() => undefined)
    for (const chat of deps.chats()) void deps.deliver(note, chat).catch(() => undefined)
  })
}
