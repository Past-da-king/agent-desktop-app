/**
 * The Vault store: every item, values and all, in ONE secret (`vault.secret`), encrypted the way the app keeps its
 * other keys (Electron safeStorage on a computer, the 0600 key file on a headless node). Nothing of it goes into the
 * synced rows table: a brain gets the whole vault in the state bundle, over the device link (devices/bundle.ts).
 *
 * Only this module and the vault guard ever hold a value. meta() and list() never carry one.
 */
import { randomBytes } from 'node:crypto'
import { parseTotp, totpAt } from './totp'

import { GATE_PREFIX, isGated, isPaymentCard, keyCode, takeFromGrant, verifyGateSignature, type GateKey } from './card-gate'

import {
  DEFAULT_VAULT_PREFS,
  VAULT_DEFAULT_FIELD,
  VAULT_FIELD_NAME,
  VAULT_KINDS,
  VAULT_REF,
  parseVaultRef,
  hostMatches,
  registrableDomain,
  vaultRefOf,
  type VaultAuditEntry,
  type VaultCardPhone,
  type VaultGateDetail,
  type VaultItemInput,
  type VaultItemMeta,
  type VaultKind,
  type VaultPasskey,
  type VaultPrefs,
} from '@agent/core'

export const VAULT_SECRET = 'vault'
const MAX_ITEMS = 5_000
const MAX_VALUE = 20_000
const MAX_AUDIT = 300
const MIN_REDACT = 12
const MIN_SCAN = 6
export function isVaultTombstone(value: string): boolean {
  return /^(?:removed|revoked)$/i.test(value.trim())
}
const WORD = /^(?:\p{Ll}+|\p{Lu}+|\p{Lu}\p{Ll}+)$/u
const TOKEN_CHAR = String.raw`[\p{L}\p{M}\p{N}_-]`

type Redaction = { needle: string; label: string; pattern: RegExp | null }

function isDistinctive(value: string): boolean {
  if (value.length < MIN_REDACT || WORD.test(value)) return false
  const counts = new Map<string, number>()
  const chars = [...value]
  for (const char of chars) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) bits += count * Math.log2(chars.length / count)
  return bits >= 32
}

function tokenPattern(needle: string): RegExp {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<!${TOKEN_CHAR})${escaped}(?!${TOKEN_CHAR})`, 'gu')
}

/**
 * The fields that hold a secret, per kind. Everything else an item holds is ordinary information and is NEVER scrubbed
 * out of text: a login's user name or email, a site, a note's plain text, the item's name, an item's tags.
 */
const SECRET_FIELDS: Readonly<Record<VaultKind, readonly string[]>> = {
  login: ['password', 'totp'],
  api_key: ['key', 'secret'],
  token: ['token', 'secret', 'totp'],
  note: [],
  passkey: ['privatekey'],
}

/** A note is plain text unless a field says it holds a secret: secret, secret-pin, secret-2. */
const NOTE_SECRET_FIELD = /^secret/

/** A payment card's own fields: what only a card holds, and what one may not read off a screen. */
const CARD_SECRET_FIELDS: readonly string[] = ['number', 'cardnumber', 'card_number', 'pan', 'cvv', 'cvc', 'cvv2', 'csc', 'expiry', 'expires', 'exp', 'pin']

/**
 * Whether one field of one item is a secret, and so the only kind of thing the Vault scrubs out of text.
 *
 * The general rule, not a list of the items he happens to have: a login's password, an api_key's key, a token's token,
 * a passkey's private key, a note's field whose name says secret, and a payment card's number, cvv or expiry. A user
 * name, an email address, a site, a note's own text and an item's name are not secrets and pass through untouched, so
 * his chat reads as he wrote it.
 *
 * `card` marks the item a payment card (vault/card-gate.ts isPaymentCard holds the tags and the shape test).
 */
export function isSecretField(kind: VaultKind, field: string, card = false): boolean {
  const name = field.trim().toLowerCase()
  if (name === '') return false
  if (card && CARD_SECRET_FIELDS.includes(name)) return true
  if (kind === 'note') return NOTE_SECRET_FIELD.test(name)
  return SECRET_FIELDS[kind].includes(name)
}

export interface SecretsLike {
  get(name: string): string | null
  set(name: string, value: string): void
  delete(name: string): void
}

/** One item as stored (inside the encrypted file only). */
export interface VaultRecord extends Omit<VaultItemMeta, 'fields' | 'gated'> {
  values: Record<string, string>
  /** When the lock was last turned on: a remove-lock proof older than this is refused. */
  lockedAt?: number
  /** The signed remove-lock confirmation that turned the lock off: other brains check it before they accept it. */
  unlockProof?: UnlockProof
}

/** His remove-lock fingerprint for one item (kind 'unlock'), as the phone signed it. */
export interface UnlockProof {
  text: string
  signature: string
  deviceId: string
}

interface VaultFile {
  v: 1
  items: VaultRecord[]
  audit: VaultAuditEntry[]
  /** When the vault last changed, for the bundle (newest wins). */
  changedAt: number
  prefs: VaultPrefs
  /** Phones enrolled to confirm card uses (docs/vault-card-gate.md). Public keys only. */
  cardKeys: GateKey[]
}

/** Only the person's own window may pass this to resolve(): Settings > Vault > Show and Copy. */
export interface ResolveOptions {
  person?: boolean
}

/** A placeholder resolved: the item, the field and the value. */
export interface VaultHit {
  item: VaultRecord
  field: string
  value: string
}

export class VaultStore {
  private cache: VaultFile | null = null
  private readonly listeners = new Set<() => void>()
  private redactList: Redaction[] | null = null

  constructor(
    private readonly secrets: SecretsLike,
    private readonly now: () => number = Date.now,
  ) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Every item without values, sorted by name. */
  list(profile?: string): VaultItemMeta[] {
    return this.file()
      .items.filter((item) => profile === undefined || item.profile === '' || item.profile === profile)
      .map(toMeta)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  get(id: string): VaultItemMeta | null {
    const item = this.file().items.find((entry) => entry.id === id)
    return item === undefined ? null : toMeta(item)
  }

  count(): number {
    return this.file().items.length
  }

  /** Add or change one item. A field left out of `fields` keeps its value; one set to '' is removed. */
  save(input: VaultItemInput, who = 'person'): VaultItemMeta {
    const file = this.file()
    const name = clean(input.name, 200)
    if (name === '') throw new Error('An item needs a name.')
    const existing = input.id === undefined ? undefined : file.items.find((item) => item.id === input.id)
    if (input.id !== undefined && input.id !== '' && existing === undefined) throw new Error('There is no such vault item.')
    // A gated item is changed, ungated or replaced only by the person, and only he moves the switch (docs/vault-card-gate.md).
    if (existing !== undefined && who !== 'person' && isGated(existing)) throw new Error('That item needs his fingerprint for each use: only Ayanda changes it, in Settings > Vault.')
    // The lock goes on here (or with lock()); it never comes off through a save, whoever saves (unlock() only).
    if (input.biometric === false && existing?.biometric !== false) throw new Error('The biometric lock comes off only in Settings > Vault, with his fingerprint.')
    if (existing === undefined && file.items.length >= MAX_ITEMS) throw new Error('The vault is full.')
    const kind: VaultKind = VAULT_KINDS.includes(input.kind as VaultKind) ? (input.kind as VaultKind) : (existing?.kind ?? 'login')

    const values: Record<string, string> = { ...(existing?.values ?? {}) }
    for (const [field, value] of Object.entries(input.fields ?? {})) {
      if (!VAULT_FIELD_NAME.test(field)) throw new Error(`"${field}" is not a field name (letters, digits, _ and -).`)
      if (typeof value !== 'string') continue
      if (value.length > MAX_VALUE) throw new Error('That value is too long.')
      if (value === '') delete values[field]
      else values[field] = value
    }

    const wantedRef = clean(input.ref ?? '', 64).toLowerCase()
    const ref = this.uniqueRef(wantedRef !== '' && VAULT_REF.test(wantedRef) ? wantedRef : existing?.ref ?? vaultRefOf(name), existing?.id)
    const url = clean(input.url ?? existing?.url ?? '', 2_000)
    const hosts = input.hosts !== undefined ? cleanList(input.hosts).map((h) => h.toLowerCase()) : existing?.hosts ?? hostsOf(url)
    const ts = this.now()
    const record: VaultRecord = {
      id: existing?.id ?? `v_${randomBytes(6).toString('hex')}`,
      name,
      ref,
      kind,
      username: clean(input.username ?? existing?.username ?? '', 500),
      url,
      hosts: hosts.length === 0 ? hostsOf(url) : hosts,
      notes: clean(input.notes ?? existing?.notes ?? '', 4_000),
      tags: input.tags !== undefined ? cleanList(input.tags) : existing?.tags ?? [],
      profile: clean(input.profile ?? existing?.profile ?? '', 100),
      values,
      revealable: input.revealable ?? existing?.revealable ?? false,
      ...((input.biometric ?? existing?.biometric) === undefined ? {} : { biometric: (input.biometric ?? existing?.biometric) as boolean }),
      ...(input.biometric === true && existing?.biometric !== true ? { lockedAt: ts } : existing?.lockedAt === undefined ? {} : { lockedAt: existing.lockedAt }),
      ...(input.biometric !== true && existing?.unlockProof !== undefined ? { unlockProof: existing.unlockProof } : {}),
      source: clean(input.source ?? existing?.source ?? '', 100),
      ...(input.passkey !== undefined ? { passkey: passkeyOf(input.passkey) ?? undefined } : existing?.passkey !== undefined ? { passkey: existing.passkey } : {}),
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
      lastUsedAt: existing?.lastUsedAt ?? 0,
      useCount: existing?.useCount ?? 0,
      revealCount: existing?.revealCount ?? 0,
    }
    const items = existing === undefined ? [...file.items, record] : file.items.map((item) => (item.id === record.id ? record : item))
    this.write({ ...file, items }, { at: ts, itemId: record.id, name: record.name, action: 'save', who })
    return toMeta(record)
  }

  remove(id: string, who = 'person'): boolean {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === id)
    if (item === undefined) return false
    if (who !== 'person' && isGated(item)) throw new Error('That item needs his fingerprint for each use: only Ayanda removes it, in Settings > Vault.')
    this.write({ ...file, items: file.items.filter((entry) => entry.id !== id) }, { at: this.now(), itemId: id, name: item.name, action: 'delete', who })
    return true
  }

  /**
   * Find an item by ref, id or exact name (any case), then by a single partial match on name or ref. With
   * `ref.field` the field is split off when the whole text is not an item.
   */
  find(text: string, profile?: string): { item: VaultRecord; field: string | null } | { error: string } {
    const whole = this.lookup(text.trim(), profile)
    if (whole !== null) return { item: whole, field: null }
    const parsed = parseVaultRef(text)
    if (parsed.field !== null) {
      const item = this.lookup(parsed.ref, profile)
      if (item !== null) return { item, field: parsed.field }
    }
    const q = text.trim().toLowerCase()
    const near = this.visible(profile).filter((item) => item.name.toLowerCase().includes(q) || item.ref.includes(q))
    if (near.length === 1) return { item: near[0]!, field: null }
    if (near.length > 1) return { error: `"${text}" matches ${near.length} vault items: ${near.slice(0, 8).map((i) => i.ref).join(', ')}. Use the ref.` }
    return { error: `There is no vault item "${text}". vault_list shows what is there.` }
  }

  /** Which item and field a placeholder or tool means (no value): the guard uses it to ask his phone first. */
  locate(text: string, field?: string, profile?: string): { itemId: string; ref: string; name: string; field: string; gated: boolean; payment: boolean } | { error: string } {
    const hit = this.hitOf(text, field, profile)
    if ('error' in hit) return hit
    return { itemId: hit.item.id, ref: hit.item.ref, name: hit.item.name, field: hit.field, gated: isGated(hit.item), payment: isPaymentCard(hit.item) }
  }

  private hitOf(text: string, field?: string, profile?: string): VaultHit | { error: string } {
    const found = this.find(text, profile)
    if ('error' in found) return found
    const item = found.item
    const want = field ?? found.field ?? VAULT_DEFAULT_FIELD[item.kind]
    let value = item.values[want]
    let name = want
    // A bare ref on an item whose only value has another name: use that one.
    if (value === undefined && field === undefined && found.field === null) {
      const names = Object.keys(item.values)
      if (names.length === 1) {
        name = names[0]!
        value = item.values[name]
      }
    }
    if (value === undefined && want === 'username' && item.username !== '') value = item.username
    if (value === undefined) {
      const names = Object.keys(item.values)
      return { error: `"${item.ref}" has no field "${want}"${names.length === 0 ? '' : `; it has ${names.join(', ')}`}.` }
    }
    return { item, field: name, value }
  }

  /**
   * The value a placeholder or tool means. The value never leaves the app's own process.
   *
   * THE chokepoint of the biometric gate: every tool path (placeholders in any tool, shell, run_code, vault_fill,
   * vault_login, vault_reveal, worker keys, files) gets its value here. A gated item comes out only inside a live
   * grant for that item and field (card-gate.ts), or for the person's own window.
   */
  resolve(text: string, field?: string, profile?: string, options: ResolveOptions = {}): VaultHit | { error: string } {
    const hit = this.hitOf(text, field, profile)
    if ('error' in hit) return hit
    if (hit.field === 'totp' && isGated(hit.item)) {
      return { error: 'Open this locked code on the paired phone and confirm there.' }
    }
    if (options.person !== true && isGated(hit.item)) {
      const taken = takeFromGrant(hit.item.id, hit.field, this.now())
      if ('error' in taken) return taken
      this.logGate(hit.item.id, 'gate-use', { ...taken.entry.detail, fields: [hit.field], decision: 'used' }, taken.entry.detail.requester)
    }
    if (hit.field === 'totp' && (hit.item.kind === 'login' || hit.item.kind === 'token')) {
      try {
        const { code, remaining_s } = totpAt(parseTotp(hit.value), this.now())
        this.usedTotpCodes.set(code, { expiresAt: this.now() + (remaining_s + 120) * 1000, ref: hit.item.ref })
        return { ...hit, value: code }
      } catch {
        return { error: 'Invalid authenticator setup in the Vault.' }
      }
    }
    return hit
  }

  /** Internal Authenticator view. Paired-device authorization takes place before this method is called. */
  authenticatorDetails(id: string, now: number, locked: boolean, includeNext = false) {
    const item = this.file().items.find(entry => entry.id === id)
    if (!item?.values.totp || isPaymentCard(item)) return null
    try {
      const config = parseTotp(item.values.totp)
      const { issuer, account, period, digits } = config
      const current = locked ? { code: '', remaining_s: 0 } : totpAt(config, now)
      const next = includeNext ? { next_code: locked ? '' : totpAt(config, now + period * 1000).code } : {}
      return { issuer, account: account || item.username, period, digits, ...current, ...next }
    } catch {
      return null
    }
  }

  authenticatorKey(deviceId: string): GateKey | undefined {
    const enrolled = this.gateKeys().find(key => key.deviceId === deviceId)
    if (enrolled) return enrolled
    const raw = this.secrets.get('authenticator-phone-keys')
    return cardKeysOf(raw ? JSON.parse(raw) : []).find(key => key.deviceId === deviceId)
  }

  setAuthenticatorKey(deviceId: string, deviceName: string, publicKey: string): void {
    if (this.authenticatorKey(deviceId)) throw new Error('This phone already has an Authenticator key.')
    const raw = this.secrets.get('authenticator-phone-keys')
    const keys = cardKeysOf(raw ? JSON.parse(raw) : [])
    keys.push({ deviceId, deviceName, publicKey, code: keyCode(publicKey), enrolledAt: this.now() })
    this.secrets.set('authenticator-phone-keys', JSON.stringify(keys))
  }

  /** Whether an item needs his fingerprint for each use. */
  gated(id: string): boolean {
    const item = this.file().items.find((entry) => entry.id === id)
    return item !== undefined && isGated(item)
  }

  /** Turn the lock on (vault_lock, or his switch). Anyone may; it is logged. */
  lock(id: string, who: string): VaultItemMeta {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === id)
    if (item === undefined) throw new Error('There is no such vault item.')
    if (item.biometric === true) return toMeta(item)
    const ts = this.now()
    const { unlockProof: _gone, ...rest } = item
    const next: VaultRecord = { ...rest, biometric: true, lockedAt: ts, updatedAt: ts }
    this.write({ ...file, items: file.items.map((entry) => (entry.id === id ? next : entry)) }, { at: ts, itemId: id, name: item.name, action: 'gate-lock', who })
    return toMeta(next)
  }

  /**
   * Take the lock off: only with his remove-lock confirmation for this item, signed by an enrolled phone after his
   * fingerprint (VaultGate.confirmUnlock, reached only from Settings > Vault). Checked here again, so no caller can
   * skip it, and kept on the item so other brains can check it too.
   */
  unlock(id: string, proof: UnlockProof): VaultItemMeta {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === id)
    if (item === undefined) throw new Error('There is no such vault item.')
    const bad = unlockProofError(item, proof, file.cardKeys)
    if (bad !== null) throw new Error(bad)
    const ts = this.now()
    const next: VaultRecord = { ...item, biometric: false, unlockProof: { ...proof }, updatedAt: ts }
    this.write({ ...file, items: file.items.map((entry) => (entry.id === id ? next : entry)) }, { at: ts, itemId: id, name: item.name, action: 'gate-unlock', who: 'person' })
    return toMeta(next)
  }

  // ---- phones that confirm (docs/vault-card-gate.md) ----

  gateKeys(): GateKey[] {
    return this.file().cardKeys.map((key) => ({ ...key }))
  }

  cardPhones(): VaultCardPhone[] {
    return this.file().cardKeys.map(({ deviceId, deviceName, code, enrolledAt }) => ({ deviceId, deviceName, code, enrolledAt }))
  }

  /** Keep a phone's key. Only the person's own window calls this (vault/ipc.ts), after he compared the codes. */
  setCardKey(key: { deviceId: string; deviceName: string; publicKey: string }, who: 'person'): VaultCardPhone {
    const file = this.file()
    const entry: GateKey = { deviceId: key.deviceId, deviceName: key.deviceName, publicKey: key.publicKey, code: keyCode(key.publicKey), enrolledAt: this.now() }
    const cardKeys = [...file.cardKeys.filter((k) => k.deviceId !== key.deviceId), entry]
    this.write({ ...file, cardKeys }, { at: entry.enrolledAt, itemId: '', name: `Phone confirmation ${key.deviceName}`, action: 'gate-enrol', who })
    return { deviceId: entry.deviceId, deviceName: entry.deviceName, code: entry.code, enrolledAt: entry.enrolledAt }
  }

  removeCardKey(deviceId: string, who: 'person'): boolean {
    const file = this.file()
    const key = file.cardKeys.find((k) => k.deviceId === deviceId)
    if (key === undefined) return false
    this.write({ ...file, cardKeys: file.cardKeys.filter((k) => k.deviceId !== deviceId) }, { at: this.now(), itemId: '', name: `Phone confirmation ${key.deviceName} removed`, action: 'delete', who })
    return true
  }

  /** One gate step in the item's history: fields, action, host, payment, requester, decision. Never a value. */
  logGate(itemId: string, action: 'gate-request' | 'gate-granted' | 'gate-denied' | 'gate-refused' | 'gate-use', detail: VaultGateDetail, who: string): void {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === itemId)
    this.write(file, { at: this.now(), itemId, name: item?.name ?? '', action, who, gate: { ...detail, fields: [...detail.fields] } }, false)
  }

  /** Count one use (placeholder, fill, login), without a write for every call within a minute. */
  markUsed(itemId: string): void {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === itemId)
    if (item === undefined) return
    const ts = this.now()
    const recent = ts - item.lastUsedAt < 60_000
    item.useCount += 1
    item.lastUsedAt = ts
    if (!recent) this.persist(file)
  }

  /** Record a reveal or a copy (the audit trail). */
  log(itemId: string, action: VaultAuditEntry['action'], who: string): void {
    const file = this.file()
    const item = file.items.find((entry) => entry.id === itemId)
    if (item === undefined) return
    if (action === 'reveal') item.revealCount += 1
    this.write(file, { at: this.now(), itemId, name: item.name, action, who }, false)
  }

  audit(limit = 100): VaultAuditEntry[] {
    return this.file().audit.slice(-Math.max(1, Math.min(MAX_AUDIT, limit))).reverse()
  }

  /**
   * Secret forms for the Git scanner, with token patterns for ambient text masking where eligible.
   * Sort longest first to handle overlapping JSON-escaped, URL-encoded and base64 forms.
   *
   * Only a secret field (isSecretField) is scrubbed. An email address typed into a login's user name field, a site, a
   * note's plain text and an item's name are his own information and are left exactly as he wrote them.
   */
  redactions(): ReadonlyArray<Redaction> {
    if (this.redactList !== null) return this.redactList
    const out = new Map<string, Redaction>()
    for (const item of this.file().items) {
      const card = isPaymentCard(item)
      for (const [field, value] of Object.entries(item.values)) {
        if (!isSecretField(item.kind, field, card)) continue
        if (value.length < MIN_SCAN || isVaultTombstone(value)) continue
        // Payment fields have a known format and retain their existing masking.
        const maskText = (card && CARD_SECRET_FIELDS.includes(field)) || isDistinctive(value)
        const label = `[vault:${item.ref}${field === VAULT_DEFAULT_FIELD[item.kind] ? '' : `.${field}`}]`
        for (const needle of formsOf(value)) {
          if (needle.length < MIN_SCAN) continue
          const existing = out.get(needle)
          if (existing === undefined || (existing.pattern === null && maskText)) {
            out.set(needle, { needle, label, pattern: maskText ? tokenPattern(needle) : null })
          }
        }
      }
    }
    this.redactList = [...out.values()].sort((a, b) => b.needle.length - a.needle.length)
    return this.redactList
  }

  private readonly usedTotpCodes = new Map<string, { expiresAt: number; ref: string }>()

  /** Take every vault value out of a text. */
  redact(text: string): string {
    if (text === '') return text
    let result = text
    for (const { needle, label, pattern } of this.redactions()) {
      if (pattern !== null && result.includes(needle)) result = result.replace(pattern, () => label)
    }
    const now = this.now()
    for (const [code, { expiresAt, ref }] of this.usedTotpCodes) {
      if (expiresAt < now) this.usedTotpCodes.delete(code)
      else result = result.replace(new RegExp(`(?<!\\d)${code}(?!\\d)`, 'g'), `[vault:${ref}.totp]`)
    }
    return result
  }

  // ---- prefs, sites and passkeys ----

  prefs(): VaultPrefs {
    const p = this.file().prefs
    return { ...p, never: [...p.never] }
  }

  setPrefs(patch: Partial<VaultPrefs>, who = 'person'): VaultPrefs {
    const file = this.file()
    const next = prefsOf({ ...file.prefs, ...patch })
    this.write({ ...file, prefs: next }, { at: this.now(), itemId: '', name: 'Vault settings', action: 'save', who })
    return this.prefs()
  }

  /** Whether to ask before an agent sees a value, or before a passkey is used. */
  asks(what: 'reveal' | 'passkey'): boolean {
    const p = this.file().prefs
    if (p.dontAsk) return false
    return what === 'reveal' ? p.askReveal : p.askPasskey
  }

  /** Logins for a page host (same site), newest first. Never a gated card: autofill reads values directly. */
  loginsFor(host: string, profile?: string): VaultRecord[] {
    return this.visible(profile)
      .filter((item) => item.kind === 'login' && hostMatches(item.hosts, host) && !isGated(item))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.updatedAt - a.updatedAt)
  }

  /** One stored item. Browser autofill reads its values directly, so a gated card is never handed out here. */
  record(id: string): VaultRecord | null {
    const item = this.file().items.find((entry) => entry.id === id) ?? null
    return item !== null && isGated(item) ? null : item
  }

  /** Passkeys for a relying party id. */
  passkeysFor(rpId: string): VaultRecord[] {
    const rp = rpId.toLowerCase()
    return this.file().items.filter((item) => item.kind === 'passkey' && item.passkey !== undefined && item.passkey.rpId.toLowerCase() === rp && item.values['privateKey'] !== undefined && !isGated(item))
  }

  /** A passkey the browser just made, or a newer sign count for one we have. */
  savePasskey(input: { rpId: string; rpName?: string; userName?: string; credentialId: string; userHandle: string; signCount: number; privateKey: string }, who: string): VaultItemMeta {
    const existing = this.file().items.find((item) => item.kind === 'passkey' && item.passkey?.credentialId === input.credentialId)
    const passkey: VaultPasskey = { rpId: input.rpId, credentialId: input.credentialId, userHandle: input.userHandle, signCount: input.signCount }
    if (existing !== undefined) {
      // A sign-in: only the sign count moves. Logged as a use, and still a change, so the other brains get it.
      const file = this.file()
      const items = file.items.map((item) => (item.id === existing.id ? { ...item, passkey, lastUsedAt: this.now(), useCount: item.useCount + 1 } : item))
      this.write({ ...file, items }, { at: this.now(), itemId: existing.id, name: existing.name, action: 'use', who })
      return toMeta(items.find((item) => item.id === existing.id)!)
    }
    const site = input.rpName !== undefined && input.rpName.trim() !== '' ? input.rpName.trim() : input.rpId
    return this.save({ name: `${site} passkey`, kind: 'passkey', username: input.userName ?? '', url: `https://${input.rpId}`, hosts: [input.rpId], passkey, source: 'browser', fields: { privateKey: input.privateKey } }, who)
  }

  /** Never offer to save passwords on this site again. */
  never(host: string): void {
    const site = registrableDomain(host)
    const p = this.prefs()
    if (site === '' || p.never.includes(site)) return
    this.setPrefs({ never: [...p.never, site] })
  }

  // ---- the bundle (devices) ----

  changedAt(): number {
    return this.file().changedAt
  }

  /** The whole vault for another brain (values included: only ever sent to a brain, over the device link). */
  exportAll(): { changedAt: number; items: VaultRecord[]; prefs: VaultPrefs; cardKeys: GateKey[] } {
    const file = this.file()
    // Use counters are this device's own: left out, so using a key is not a change to send to every brain.
    return { changedAt: file.changedAt, items: file.items.map((item) => ({ ...item, values: { ...item.values }, lastUsedAt: 0, useCount: 0, revealCount: 0 })), prefs: { ...file.prefs, never: [...file.prefs.never] }, cardKeys: file.cardKeys.map((key) => ({ ...key })) }
  }

  /** Take another brain's vault when it is newer. True when it was taken. */
  replaceAll(incoming: { changedAt: number; items: unknown[]; prefs?: unknown; cardKeys?: unknown }, force = false): boolean {
    const file = this.file()
    if (!force && !(incoming.changedAt > file.changedAt)) return false
    const mine = new Map(file.items.map((item) => [item.id, item]))
    const items = incoming.items
      .map(recordOf)
      .filter((item): item is VaultRecord => item !== null)
      .map((item) => {
        const own = mine.get(item.id)
        if (own === undefined) return item
        // A replicated change may never take a lock off without his signed remove-lock confirmation for that item.
        if (isGated(own) && !isGated(item) && unlockProofError(own, item.unlockProof, file.cardKeys) !== null) return own
        return { ...item, lastUsedAt: own.lastUsedAt, useCount: own.useCount, revealCount: own.revealCount }
      })
    // A locked item dropped by the incoming copy stays: a replica cannot delete its way around the lock.
    for (const own of file.items) if (isGated(own) && !items.some((item) => item.id === own.id)) items.push(own)
    this.cache = { v: 1, items, audit: file.audit, changedAt: incoming.changedAt, prefs: incoming.prefs === undefined ? file.prefs : prefsOf(incoming.prefs), cardKeys: incoming.cardKeys === undefined ? file.cardKeys : cardKeysOf(incoming.cardKeys) }
    this.persist(this.cache)
    this.changed()
    return true
  }

  // ---- inside ----

  private visible(profile?: string): VaultRecord[] {
    return this.file().items.filter((item) => profile === undefined || item.profile === '' || item.profile === profile)
  }

  private lookup(text: string, profile?: string): VaultRecord | null {
    if (text === '') return null
    const q = text.toLowerCase()
    const items = this.visible(profile)
    return items.find((item) => item.ref === q) ?? items.find((item) => item.id === text) ?? oneOf(items.filter((item) => item.name.toLowerCase() === q))
  }

  private uniqueRef(base: string, selfId: string | undefined): string {
    const taken = new Set(this.file().items.filter((item) => item.id !== selfId).map((item) => item.ref))
    if (!taken.has(base)) return base
    for (let n = 2; n < 10_000; n += 1) {
      const candidate = `${base.slice(0, 60)}-${n}`
      if (!taken.has(candidate)) return candidate
    }
    return `${base.slice(0, 50)}-${randomBytes(3).toString('hex')}`
  }

  private file(): VaultFile {
    if (this.cache !== null) return this.cache
    const raw = this.secrets.get(VAULT_SECRET)
    let parsed: VaultFile = { v: 1, items: [], audit: [], changedAt: 0, prefs: { ...DEFAULT_VAULT_PREFS }, cardKeys: [] }
    if (raw !== null && raw.trim() !== '') {
      const data = JSON.parse(raw) as Partial<VaultFile>
      parsed = {
        v: 1,
        items: Array.isArray(data.items) ? data.items.map(recordOf).filter((item): item is VaultRecord => item !== null) : [],
        audit: Array.isArray(data.audit) ? data.audit.slice(-MAX_AUDIT) : [],
        changedAt: typeof data.changedAt === 'number' ? data.changedAt : 0,
        prefs: prefsOf(data.prefs),
        cardKeys: cardKeysOf(data.cardKeys),
      }
    }
    this.cache = parsed
    return parsed
  }

  private write(file: VaultFile, entry: VaultAuditEntry, contentChanged = true): void {
    const next: VaultFile = { ...file, audit: [...file.audit, entry].slice(-MAX_AUDIT), changedAt: contentChanged ? Math.max(this.now(), file.changedAt + 1) : file.changedAt }
    this.cache = next
    this.persist(next)
    if (contentChanged) this.changed()
  }

  private persist(file: VaultFile): void {
    this.secrets.set(VAULT_SECRET, JSON.stringify(file))
  }

  private changed(): void {
    this.redactList = null
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // One listener failing must not stop the others.
      }
    }
  }
}

function toMeta(item: VaultRecord): VaultItemMeta {
  const { values, lockedAt: _l, unlockProof: _u, ...rest } = item
  return { ...rest, hosts: [...item.hosts], tags: [...item.tags], fields: Object.keys(values), gated: isGated(item) }
}

function oneOf<T>(list: T[]): T | null {
  return list.length === 1 ? list[0]! : null
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function cleanList(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((entry) => clean(entry, 100)).filter((entry) => entry !== ''))].slice(0, 30)
}

/** The host names in a url-ish text: "https://my.site.com/login (old)" -> ["my.site.com"]. */
export function hostsOf(url: string): string[] {
  const out: string[] = []
  for (const match of url.matchAll(/(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) {
    const host = match[1]!.toLowerCase()
    if (!out.includes(host)) out.push(host)
  }
  return out.slice(0, 10)
}

export function formsOf(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), Buffer.from(value, 'utf8').toString('base64')]
  // base64 without its padding, as it sits inside a longer encoded string
  forms.push(forms[3]!.replace(/=+$/, ''))
  return [...new Set(forms)]
}

function recordOf(raw: unknown): VaultRecord | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r['id'] !== 'string' || typeof r['name'] !== 'string') return null
  const values: Record<string, string> = {}
  if (typeof r['values'] === 'object' && r['values'] !== null) {
    for (const [k, v] of Object.entries(r['values'] as Record<string, unknown>)) if (typeof v === 'string' && VAULT_FIELD_NAME.test(k)) values[k] = v
  }
  const str = (key: string): string => (typeof r[key] === 'string' ? (r[key] as string) : '')
  const num = (key: string): number => (typeof r[key] === 'number' ? (r[key] as number) : 0)
  const kind = VAULT_KINDS.includes(r['kind'] as VaultKind) ? (r['kind'] as VaultKind) : 'login'
  return {
    id: r['id'],
    name: r['name'],
    ref: VAULT_REF.test(str('ref')) ? str('ref') : vaultRefOf(r['name']),
    kind,
    username: str('username'),
    url: str('url'),
    hosts: cleanList(r['hosts']),
    notes: str('notes'),
    tags: cleanList(r['tags']),
    profile: str('profile'),
    values,
    revealable: r['revealable'] === true,
    ...(typeof r['biometric'] === 'boolean' ? { biometric: r['biometric'] } : {}),
    ...(typeof r['lockedAt'] === 'number' ? { lockedAt: r['lockedAt'] } : {}),
    ...(proofOf(r['unlockProof']) === null ? {} : { unlockProof: proofOf(r['unlockProof'])! }),
    ...(passkeyOf(r['passkey']) === null ? {} : { passkey: passkeyOf(r['passkey'])! }),
    source: str('source'),
    createdAt: num('createdAt'),
    updatedAt: num('updatedAt'),
    lastUsedAt: num('lastUsedAt'),
    useCount: num('useCount'),
    revealCount: num('revealCount'),
  }
}

function passkeyOf(raw: unknown): VaultPasskey | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r['rpId'] !== 'string' || typeof r['credentialId'] !== 'string') return null
  return {
    rpId: r['rpId'],
    credentialId: r['credentialId'],
    userHandle: typeof r['userHandle'] === 'string' ? r['userHandle'] : '',
    signCount: typeof r['signCount'] === 'number' ? r['signCount'] : 0,
  }
}

function prefsOf(raw: unknown): VaultPrefs {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const flag = (key: keyof VaultPrefs): boolean => (typeof r[key] === 'boolean' ? (r[key] as boolean) : (DEFAULT_VAULT_PREFS[key] as boolean))
  return {
    askReveal: flag('askReveal'),
    askPasskey: flag('askPasskey'),
    offerSave: flag('offerSave'),
    dontAsk: flag('dontAsk'),
    never: Array.isArray(r['never']) ? [...new Set((r['never'] as unknown[]).filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase()))].slice(0, 500) : [],
  }
}

function cardKeysOf(raw: unknown): GateKey[] {
  if (!Array.isArray(raw)) return []
  const out: GateKey[] = []
  for (const entry of raw.slice(0, 20)) {
    if (typeof entry !== 'object' || entry === null) continue
    const r = entry as Record<string, unknown>
    if (typeof r['deviceId'] !== 'string' || typeof r['publicKey'] !== 'string' || r['deviceId'] === '' || r['publicKey'] === '') continue
    const publicKey = r['publicKey']
    out.push({ deviceId: r['deviceId'], deviceName: typeof r['deviceName'] === 'string' ? r['deviceName'] : 'Phone', publicKey, code: keyCode(publicKey), enrolledAt: typeof r['enrolledAt'] === 'number' ? r['enrolledAt'] : 0 })
  }
  return out
}

function proofOf(raw: unknown): UnlockProof | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r['text'] !== 'string' || typeof r['signature'] !== 'string' || typeof r['deviceId'] !== 'string') return null
  return { text: r['text'], signature: r['signature'], deviceId: r['deviceId'] }
}

/**
 * Why a remove-lock proof does not take this item's lock off, or null when it does: it must be a kind 'unlock'
 * request for this very item, signed by an enrolled phone key, made after the lock was last turned on. A use or
 * payment confirmation is a different kind and never counts.
 */
export function unlockProofError(item: VaultRecord, proof: UnlockProof | undefined, keys: GateKey[]): string | null {
  if (proof === undefined) return 'The lock comes off only with his remove-lock fingerprint, from Settings > Vault.'
  if (!proof.text.startsWith(GATE_PREFIX)) return 'That is not a remove-lock confirmation.'
  let request: Record<string, unknown>
  try {
    request = JSON.parse(proof.text.slice(GATE_PREFIX.length)) as Record<string, unknown>
  } catch {
    return 'That is not a remove-lock confirmation.'
  }
  if (request['kind'] !== 'unlock') return 'A use confirmation cannot take a lock off.'
  if (request['itemId'] !== item.id) return 'That confirmation is for another item.'
  const issuedAt = typeof request['issuedAt'] === 'number' ? request['issuedAt'] : 0
  if (issuedAt <= (item.lockedAt ?? 0)) return 'That confirmation is older than the lock.'
  const key = keys.find((k) => k.deviceId === proof.deviceId)
  if (key === undefined) return 'That confirmation is not from an enrolled phone.'
  if (!verifyGateSignature(key.publicKey, proof.text, proof.signature)) return 'That confirmation is not signed by the enrolled phone.'
  return null
}
