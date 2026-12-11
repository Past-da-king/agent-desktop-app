/**
 * One Vault ref in his chat, drawn as a chip: the item's name, pressed to show the value once.
 *
 * A ref is what a redaction leaves behind (`[vault:ref]`, `[vault:ref.field]`) or what an agent writes (the same ref
 * inside double braces). The chip shows the NAME and never the value. Pressed, it asks the main process for the value
 * (agent.vault.reveal, the person's own window) and draws it once in monospace beside the chip with a Copy button;
 * pressed again it only copies. The value lives in this component's own state and nowhere else: not in a chat row, not
 * in a store, not in storage, not in a log. Escape, a click outside, or the chip leaving the screen clears it.
 */
import type { AgentApi, VaultItemMeta } from '@agent/core'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { vaultChipLabel, vaultItemFor, type VaultToken } from '../lib/vaultChip'
import { Icon } from './Icon'

/** How long "Copied" stays on the copy button. */
const COPIED_MS = 1600

/** Whether a node is part of a Vault chip (this one or another): moving between two chips is not leaving one. */
function inVaultChip(node: Element | null): boolean {
  return node !== null && typeof node.closest === 'function' && node.closest('.vc') !== null
}

/**
 * The window's Vault API, read when a chip is asked for it and not a moment before: this module is drawn on the server
 * (a test renders the markdown, a report is rendered ahead), where there is no window to ask.
 */
async function vaultApi(): Promise<AgentApi['vault']> {
  const { agent } = await import('../bridge')
  return agent.vault
}

/** Items read once for every chip on the screen; the Vault changing clears it. */
let itemsOnce: Promise<VaultItemMeta[]> | null = null

async function readItems(): Promise<VaultItemMeta[]> {
  itemsOnce ??= vaultApi()
    .then((vault) => vault.list())
    .catch((): VaultItemMeta[] => {
      itemsOnce = null
      return []
    })
  return itemsOnce
}

/** Forget the items that were read: the Vault changed, or a test wants a clean slate. */
export function forgetVaultChips(): void {
  itemsOnce = null
}

/** The pure half, re-exported so a caller that has the chip can also read and name a ref (renderer/lib/vaultChip.ts). */
export { parseVaultToken, splitVaultTokens, vaultChipLabel, vaultItemFor, type VaultSpan, type VaultToken } from '../lib/vaultChip'

export interface VaultChipProps {
  /** The ref part of the token: what the Vault is asked for. */
  itemRef: string
  /** The field the token named, when it named one. */
  field?: string | null
  /** The whole token as written, when it may carry an item's name rather than its ref. */
  text?: string
  /** Words to show instead of the item's own name. Never a value. */
  label?: string
}

export function VaultChip({ itemRef, field = null, text, label }: VaultChipProps): JSX.Element {
  const token: VaultToken = useMemo(() => ({ raw: text ?? itemRef, text: text ?? itemRef, ref: itemRef, field }), [itemRef, field, text])
  const [item, setItem] = useState<VaultItemMeta | null | undefined>(undefined)
  const [value, setValue] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const alive = useRef(true)
  const box = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    alive.current = true
    setValue(null)
    setNote('')
    void readItems()
      .then((items) => {
        if (alive.current) setItem(vaultItemFor(items, token))
      })
      .catch(() => {
        if (alive.current) setItem(null)
      })
    return () => {
      // The value goes with the chip: it is this component's own state and nothing else holds it.
      alive.current = false
      setValue(null)
    }
  }, [token])

  // A press anywhere else clears what is on screen. The press that opens another chip is not "elsewhere", so a reflow
  // cannot swallow the click.
  useEffect(() => {
    if (value === null) return
    const away = (event: Event): void => {
      if (inVaultChip(event.target as Element | null)) return
      setValue(null)
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [value])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS)
    return () => window.clearTimeout(timer)
  }, [copied])

  const name = label ?? vaultChipLabel(item ?? null, token)

  const hide = useCallback((): void => {
    setValue(null)
  }, [])

  const copy = useCallback(async (): Promise<void> => {
    if (item === null || item === undefined) return
    try {
      const vault = await vaultApi()
      await vault.copy(item.id, field ?? '')
      if (!alive.current) return
      setNote('')
      setCopied(true)
    } catch (cause) {
      if (alive.current) setNote(cause instanceof Error ? cause.message : 'Could not copy it.')
    }
  }, [item, field])

  const reveal = useCallback(async (): Promise<void> => {
    if (item === null) {
      setNote(`There is no vault item "${itemRef}" any more.`)
      return
    }
    if (item === undefined || busy) return
    setBusy(true)
    setNote('')
    try {
      const vault = await vaultApi()
      const shown = await vault.reveal(item.id, field ?? '')
      if (alive.current) setValue(shown)
    } catch (cause) {
      if (alive.current) setNote(cause instanceof Error ? cause.message : 'Could not show it.')
    } finally {
      if (alive.current) setBusy(false)
    }
  }, [item, itemRef, field, busy])

  // One press shows it; from then on a press only copies, so the value is revealed once.
  const press = (): void => {
    if (value !== null) {
      void copy()
      return
    }
    void reveal()
  }

  return (
    <span
      className={`vc${value !== null ? ' on' : ''}`}
      ref={box}
      onBlur={(event) => {
        if (value === null) return
        if (inVaultChip(event.relatedTarget as Element | null)) return
        hide()
      }}
    >
      <button
        type="button"
        className={`vc-chip${value !== null ? ' on' : ''}`}
        onClick={press}
        disabled={item === undefined}
        aria-expanded={value !== null}
        aria-label={value === null ? `Show ${name} from the Vault` : `Copy ${name}`}
        title={value === null ? `Show ${name} from the Vault` : `Copy ${name}`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') hide()
        }}
      >
        <Icon name="key" size={14} />
        <span className="vc-n">{name}</span>
      </button>
      {value !== null ? (
        // The value and its Copy are one box, so they wrap to the next line together and the value never breaks in
        // the middle of a token, at 390 as at 1440 (11 Dec 2026).
        <span className="vc-box">
          <code className="vc-val">{value}</code>
          <button type="button" className="vc-copy" onClick={() => void copy()} aria-label={`Copy ${name}`} title={copied ? 'Copied' : `Copy ${name}`}>
            <Icon name={copied ? 'check' : 'copy'} size={15} />
          </button>
        </span>
      ) : null}
      {note !== '' ? <span className="vc-note">{note}</span> : null}
      {value === null && item !== null && item !== undefined && item.fields.length === 0 ? <span className="vc-note">No value saved</span> : null}
    </span>
  )
}
