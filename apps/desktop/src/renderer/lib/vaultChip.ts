/**
 * A Vault ref written in text the person reads, found and named. The pure half of ui/VaultChip.tsx, kept apart from it
 * so it can be tested without a window: no bridge, no DOM, no state.
 *
 * Two spellings mean the same item:
 *  - what a redaction leaves behind: `[vault:ref]` and `[vault:ref.field]` (main/vault/store.ts labelOf), and
 *  - what an agent writes: the same ref inside double braces.
 */
import { VAULT_DEFAULT_FIELD, parseVaultRef, type VaultItemMeta } from '@agent/core'

/** One Vault ref found in a text. */
export interface VaultToken {
  /** Exactly as it was written, brackets and all. */
  raw: string
  /** What sits inside the brackets: a ref, an item id or an item's name, with an optional `.field`. */
  text: string
  /** The ref part: what the Vault is asked for. */
  ref: string
  /** The field, when the text named one. */
  field: string | null
}

/** A line of text cut into plain runs and the Vault refs in it, in order. */
export type VaultSpan = { kind: 'text'; text: string } | { kind: 'vault'; token: VaultToken }

/** One ref of either spelling. No space inside, so an ordinary bracket in prose is never a ref. */
const VAULT_TOKEN = /\[vault:([^[\]\s]+)\]|\{\{vault:([^{}\s]+)\}\}/gi

/** A ref, an id or a name, with an optional field: what may sit inside the brackets. */
const INNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,96}$/

/** The first Vault ref in a text, or null. The whole text may be one (`[vault:groq]`). */
export function parseVaultToken(text: string): VaultToken | null {
  VAULT_TOKEN.lastIndex = 0
  const match = VAULT_TOKEN.exec(text)
  if (match === null) return null
  const inner = (match[1] ?? match[2] ?? '').trim()
  if (!INNER.test(inner)) return null
  const parsed = parseVaultRef(inner)
  return { raw: match[0], text: inner, ref: parsed.ref, field: parsed.field }
}

/** Every Vault ref in a line, with the plain text between them. A line with none comes back as one text run. */
export function splitVaultTokens(text: string): VaultSpan[] {
  const spans: VaultSpan[] = []
  let at = 0
  VAULT_TOKEN.lastIndex = 0
  for (let match = VAULT_TOKEN.exec(text); match !== null; match = VAULT_TOKEN.exec(text)) {
    const inner = (match[1] ?? match[2] ?? '').trim()
    if (!INNER.test(inner)) continue
    if (match.index > at) spans.push({ kind: 'text', text: text.slice(at, match.index) })
    const parsed = parseVaultRef(inner)
    spans.push({ kind: 'vault', token: { raw: match[0], text: inner, ref: parsed.ref, field: parsed.field } })
    at = match.index + match[0].length
  }
  if (at < text.length) spans.push({ kind: 'text', text: text.slice(at) })
  return spans.length === 0 ? [{ kind: 'text', text }] : spans
}

/**
 * The item a ref means, the way the Vault itself looks one up (main/vault/store.ts find): the ref, then the id, then
 * the exact name, then a single partial match on either. Null when it is not there, or more than one matches.
 */
export function vaultItemFor(items: readonly VaultItemMeta[], token: VaultToken): VaultItemMeta | null {
  const whole = token.text.toLowerCase()
  const named = (want: string): VaultItemMeta | null =>
    items.find((item) => item.ref.toLowerCase() === want) ??
    items.find((item) => item.id === token.text || item.id === want) ??
    items.find((item) => item.name.toLowerCase() === want) ??
    null
  const exact = named(whole) ?? (token.field === null ? null : named(token.ref.toLowerCase()))
  if (exact !== null) return exact
  const q = whole
  const near = items.filter((item) => item.name.toLowerCase().includes(q) || item.ref.includes(q))
  return near.length === 1 ? near[0]! : null
}

/**
 * What a chip says: the item's name, and the field after a dash only when the ref names one that is not the item's own
 * main field ("Claude key - token"). An item that is gone (or not read yet) shows the ref, which is what he can search
 * the Vault for. Never a value.
 */
export function vaultChipLabel(item: VaultItemMeta | null, token: VaultToken): string {
  const base = item === null ? token.ref : item.name
  if (token.field === null) return base
  if (item !== null && token.field === VAULT_DEFAULT_FIELD[item.kind]) return base
  return `${base} - ${token.field}`
}
