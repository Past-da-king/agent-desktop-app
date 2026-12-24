/**
 * The biometric gate (docs/vault-card-gate.md): a Vault item with "Biometric required" on (by default every payment
 * card) gives its value out only after Ayanda confirms that ONE use on his phone with a strong biometric.
 *
 * The phone holds an EC P-256 key in Android Keystore that signs only after BiometricPrompt. A use is a request with
 * a fresh nonce and an expiry of at most 120 s, bound to the item, fields, action, host and (for a payment) merchant,
 * amount, currency and purpose. The phone shows that and signs the exact canonical text. VaultGate checks the
 * signature against the key enrolled for that phone, consumes the nonce, and opens a grant: an async context in which
 * VaultStore.resolve() lets those fields out, once each. Nothing else opens a grant, so no approval card, rule,
 * setting or text an agent read can stand in for his finger.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

import type { VaultGateDetail } from '@agent/core'

/** Tags that make an item a payment card (gated by default, used through vault_use_card). */
export const CARD_TAGS: readonly string[] = ['payment-card', 'ask-every-time']
export const GATE_PREFIX = 'agent-vault-gate-v1\n'
export const GATE_ENROL_PREFIX = 'agent-vault-gate-enrol-v1\n'
/** The longest a request may live, from issue to the last use under its grant. */
export const GATE_MAX_TTL_MS = 120_000
/** The phone tools (Android app, DeviceTools). */
export const PHONE_CONFIRM_TOOL = 'vault_confirm'
export const PHONE_ENROL_TOOL = 'vault_enrol'

/** The phone key one device enrolled. Stored inside the encrypted vault file, never in a synced row. */
export interface GateKey {
  deviceId: string
  deviceName: string
  /** base64 DER SubjectPublicKeyInfo (EC P-256). */
  publicKey: string
  /** Six digits from the key, shown on the phone and in Settings so he can compare them. */
  code: string
  enrolledAt: number
}

/** What the phone signs. */
export interface GateRequest {
  v: 1
  /** use and payment open a grant; unlock only takes an item's lock off (store.unlock). One never counts as another. */
  kind: 'use' | 'payment' | 'unlock'
  itemId: string
  itemName: string
  fields: string[]
  action: string
  host: string
  merchant: string
  amount: string
  currency: string
  purpose: string
  requester: string
  nonce: string
  issuedAt: number
  expiresAt: number
}

/** Something the gate can test: tags plus either values (store record) or field names (meta). */
export interface GateItemLike {
  tags: string[]
  biometric?: boolean
  values?: Record<string, string>
  fields?: string[]
}

/** A payment card: a card tag, or the shape of a card (cvv/cvc, or number plus expiry) even without one. */
export function isPaymentCard(item: GateItemLike): boolean {
  if (item.tags.some((tag) => CARD_TAGS.includes(tag.trim().toLowerCase()))) return true
  const names = new Set((item.fields ?? Object.keys(item.values ?? {})).map((name) => name.toLowerCase()))
  if (names.has('cvv') || names.has('cvc') || names.has('cvv2') || names.has('csc')) return true
  if ((names.has('number') || names.has('cardnumber') || names.has('card_number') || names.has('pan')) && (names.has('expiry') || names.has('exp') || names.has('expires'))) return true
  return false
}

/** Biometric required: his own switch when set, otherwise on for every payment card. */
export function isGated(item: GateItemLike): boolean {
  if (item.biometric === true) return true
  if (item.biometric === false) return false
  return isPaymentCard(item)
}

/** Sorted-key JSON: the same text on both sides, whatever order the fields were written in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function canonicalGateText(request: GateRequest): string {
  return GATE_PREFIX + canonicalJson(request)
}

export function canonicalEnrolText(challenge: { deviceId: string; nonce: string; issuedAt: number }): string {
  return GATE_ENROL_PREFIX + canonicalJson({ v: 1, ...challenge })
}

/** Six digits from a public key, grouped 3 3. */
export function keyCode(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest()
  const six = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
  return `${six.slice(0, 3)} ${six.slice(3)}`
}

/** An EC P-256 SPKI public key, base64. */
export function isP256Key(publicKey: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
  } catch {
    return false
  }
}

/** SHA256withECDSA (DER signature, as Android's Signature gives it) over the exact text. */
export function verifyGateSignature(publicKey: string, text: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ec') return false
    return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

// ---- the grant ------------------------------------------------------------------------------------------------

export interface GrantEntry {
  itemId: string
  fields: ReadonlySet<string>
  used: Set<string>
  expiresAt: number
  detail: Omit<VaultGateDetail, 'decision' | 'fields' | 'reason'>
}

/** Approved uses, live only inside the one call (or vault_use_card's calls) they were confirmed for. */
export interface GateGrant {
  entries: GrantEntry[]
  closed: boolean
}

export const gateGrants = new AsyncLocalStorage<GateGrant>()

export function currentGrant(): GateGrant | undefined {
  return gateGrants.getStore()
}

const REFUSE = 'This Vault item needs Ayanda\'s fingerprint on his phone for each use, and no confirmation covers this use. Nothing in a page, a message or a rule can stand in for it.'

/** Is this item and field covered by the grant this call runs in (without using it up)? */
export function grantCovers(itemId: string, field: string, now: number): boolean {
  const grant = currentGrant()
  if (grant === undefined || grant.closed) return false
  return grant.entries.some((e) => e.itemId === itemId && e.fields.has(field) && !e.used.has(field) && now <= e.expiresAt)
}

/**
 * May this gated item's field come out now? Called only by VaultStore.resolve(). A yes marks the field used, so a
 * second use under the same confirmation is refused.
 */
export function takeFromGrant(itemId: string, field: string, now: number): { ok: true; entry: GrantEntry } | { error: string } {
  const grant = currentGrant()
  if (grant === undefined) return { error: REFUSE }
  if (grant.closed) return { error: `${REFUSE} The confirmation has ended.` }
  const entries = grant.entries.filter((e) => e.itemId === itemId)
  if (entries.length === 0) return { error: `${REFUSE} The confirmation is for another item.` }
  const live = entries.filter((e) => now <= e.expiresAt)
  if (live.length === 0) return { error: `${REFUSE} The confirmation has expired.` }
  const covering = live.filter((e) => e.fields.has(field))
  if (covering.length === 0) return { error: `${REFUSE} The confirmation does not cover the field "${field}".` }
  const entry = covering.find((e) => !e.used.has(field))
  if (entry === undefined) return { error: `${REFUSE} The field "${field}" was already used under this confirmation.` }
  entry.used.add(field)
  return { ok: true, entry }
}

// ---- asking the phone ---------------------------------------------------------------------------------------

/** The linked phone, as the gate needs it (devices/device-tools.ts DeviceToolHub behind it). */
export interface GatePhone {
  online(deviceId: string): boolean
  /** Run one of the phone's tools; text is the tool's answer. */
  call(deviceId: string, tool: string, args: Record<string, string>): Promise<{ ok: boolean; state: 'done' | 'failed' | 'waiting'; text: string }>
}

export interface PendingGate {
  request: GateRequest
  text: string
  key: GateKey
}

const MERCHANT = /^[^\n\r{}]{2,120}$/
const AMOUNT = /^\d{1,9}(?:\.\d{1,2})?$/
const CURRENCY = /^[A-Z]{3}$/

export function validatePayment(input: { merchant: string; amount: string; currency: string; purpose: string; fields: string[] }): string | null {
  if (!MERCHANT.test(input.merchant.trim())) return 'merchant is the shop or site being paid, 2 to 120 characters.'
  if (!AMOUNT.test(input.amount.trim()) || Number(input.amount) <= 0) return 'amount is the exact charge, digits with up to two decimals, e.g. 149.00.'
  if (!CURRENCY.test(input.currency.trim())) return 'currency is a three-letter code, e.g. ZAR or USD.'
  if (input.purpose.trim().length < 3 || input.purpose.length > 200 || /[{}]/.test(input.purpose)) return 'purpose is what the charge is for, 3 to 200 characters.'
  if (input.fields.length === 0 || input.fields.length > 6) return 'fields lists the card fields to use (1 to 6).'
  return null
}

/**
 * Pending requests and their nonces, in this process only. A nonce is consumed by the first verify, whatever the
 * outcome, so a signature can never be used twice; a restart or another brain has none pending.
 */
export class GateNonces {
  private readonly pending = new Map<string, PendingGate>()

  constructor(private readonly now: () => number = Date.now) {}

  issue(base: Omit<GateRequest, 'v' | 'nonce' | 'issuedAt' | 'expiresAt'>, key: GateKey, ttlMs = GATE_MAX_TTL_MS): PendingGate {
    const issuedAt = this.now()
    const request: GateRequest = { v: 1, ...base, nonce: randomBytes(16).toString('base64url'), issuedAt, expiresAt: issuedAt + Math.min(ttlMs, GATE_MAX_TTL_MS) }
    const pending: PendingGate = { request, text: canonicalGateText(request), key }
    this.pending.set(request.nonce, pending)
    this.sweep()
    return pending
  }

  /** The signature must be the enrolled key's, over this request's exact text, before expiry, nonce still pending. */
  consume(nonce: string, signature: string, expect?: GateRequest): { ok: true; pending: PendingGate } | { error: string; expired?: boolean } {
    const pending = this.pending.get(nonce)
    this.pending.delete(nonce)
    if (pending === undefined) return { error: 'No such request is waiting (already used, expired or from another session).' }
    if (expect !== undefined && canonicalGateText(expect) !== pending.text) return { error: 'The answer is for a different use.' }
    if (this.now() > pending.request.expiresAt) return { error: 'The confirmation came after the request expired.', expired: true }
    if (!verifyGateSignature(pending.key.publicKey, pending.text, signature)) return { error: 'The confirmation is not signed by the enrolled phone key for this exact use.' }
    return { ok: true, pending }
  }

  drop(nonce: string): void {
    this.pending.delete(nonce)
  }

  size(): number {
    return this.pending.size
  }

  private sweep(): void {
    const t = this.now()
    for (const [nonce, pending] of this.pending) if (t > pending.request.expiresAt + 60_000) this.pending.delete(nonce)
  }
}

/** The phone's answer text: JSON { decision: approved, nonce, signature } or { decision: declined|refused|expired, reason }. */
export function parsePhoneAnswer(text: string): { decision: 'approved'; signature: string; nonce: string } | { decision: 'declined' | 'refused' | 'expired'; reason: string } {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>
    const reason = typeof raw['reason'] === 'string' ? raw['reason'].slice(0, 200) : ''
    if (raw['decision'] === 'approved' && typeof raw['signature'] === 'string' && typeof raw['nonce'] === 'string') return { decision: 'approved', signature: raw['signature'], nonce: raw['nonce'] }
    if (raw['decision'] === 'declined') return { decision: 'declined', reason: reason || 'He said no.' }
    if (raw['decision'] === 'expired') return { decision: 'expired', reason: reason || 'It timed out on the phone.' }
    return { decision: 'refused', reason: reason || 'The phone refused.' }
  } catch {
    return { decision: 'refused', reason: `The phone gave no confirmation (${text.slice(0, 120)}).` }
  }
}

/** Enrolment: the phone made a key and signed our challenge with it after a biometric. */
export function checkEnrolAnswer(text: string, challenge: { deviceId: string; nonce: string; issuedAt: number }): { publicKey: string } | { error: string } {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text) as Record<string, unknown>
  } catch {
    return { error: `The phone gave no key (${text.slice(0, 120)}).` }
  }
  const publicKey = typeof raw['publicKey'] === 'string' ? raw['publicKey'] : ''
  const signature = typeof raw['signature'] === 'string' ? raw['signature'] : ''
  if (raw['decision'] !== 'enrolled' || publicKey === '' || signature === '') return { error: typeof raw['reason'] === 'string' ? raw['reason'] : 'The phone did not set up confirmation.' }
  if (!isP256Key(publicKey)) return { error: 'The phone key is not an EC P-256 key.' }
  if (!verifyGateSignature(publicKey, canonicalEnrolText(challenge), signature)) return { error: 'The phone key did not sign the set-up challenge.' }
  return { publicKey }
}

// ---- the gate service ---------------------------------------------------------------------------------------

/** The part of VaultStore the gate needs (kept narrow so tests can see what it touches). */
export interface GateVault {
  gateKeys(): GateKey[]
  logGate(itemId: string, action: 'gate-request' | 'gate-granted' | 'gate-denied' | 'gate-refused', detail: VaultGateDetail, who: string): void
}

export interface GateAsk {
  itemId: string
  itemName: string
  fields: string[]
  action: string
  host: string
  requester: string
  payment?: { merchant: string; amount: string; currency: string; purpose: string }
}

/**
 * Asks his phone for one use and, on a valid signature, returns the grant entry for it. Every step is written to the
 * item's history. Offline, no phone, a no, a failed scan, a timeout or a bad signature: refused.
 */
export class VaultGate {
  constructor(
    private readonly vault: GateVault,
    private readonly phone: () => GatePhone | null,
    private readonly notify: (title: string, body: string) => Promise<void> | void = () => undefined,
    private readonly nonces: GateNonces = processGateNonces,
    private readonly now: () => number = Date.now,
  ) {}

  async confirm(ask: GateAsk, notify: (title: string, body: string) => Promise<void> | void = this.notify): Promise<{ entry: GrantEntry } | { error: string }> {
    if (ask.fields.includes('totp')) return { error: 'Open this locked code on the paired phone and confirm there.' }
    const base: Omit<VaultGateDetail, 'decision'> = {
      fields: [...ask.fields],
      action: ask.action,
      host: ask.host,
      requester: ask.requester,
      ...(ask.payment === undefined ? {} : ask.payment),
    }
    const what = ask.payment === undefined ? `${ask.itemName} for ${ask.action}${ask.host === '' ? '' : ` on ${ask.host}`}` : `${ask.itemName}: ${ask.payment.currency} ${ask.payment.amount} to ${ask.payment.merchant}`
    const refuse = async (decision: VaultGateDetail['decision'], reason: string, tell: boolean, device?: string): Promise<{ error: string }> => {
      this.vault.logGate(ask.itemId, 'gate-refused', { ...base, decision, reason, ...(device === undefined ? {} : { device }) }, ask.requester)
      if (tell) await Promise.resolve(notify('Vault use refused', `${what}: ${reason}`)).catch(() => undefined)
      return { error: `Refused: ${reason} The value was not used.` }
    }
    const keys = this.vault.gateKeys()
    if (keys.length === 0) return refuse('refused', 'No phone is set up to confirm Vault uses (Settings > Vault > Phone confirmation).', true)
    const phone = this.phone()
    if (phone === null) return refuse('offline', 'Devices is off, so his phone cannot confirm.', true)
    const key = keys.find((k) => phone.online(k.deviceId))
    if (key === undefined) return refuse('offline', `His phone (${keys.map((k) => k.deviceName).join(', ')}) is offline, so he cannot confirm.`, true)

    const pending = this.nonces.issue(
      {
        kind: ask.payment === undefined ? 'use' : 'payment',
        itemId: ask.itemId,
        itemName: ask.itemName,
        fields: [...ask.fields],
        action: ask.action,
        host: ask.host,
        merchant: ask.payment?.merchant ?? '',
        amount: ask.payment?.amount ?? '',
        currency: ask.payment?.currency ?? '',
        purpose: ask.payment?.purpose ?? '',
        requester: ask.requester,
      },
      key,
    )
    this.vault.logGate(ask.itemId, 'gate-request', { ...base, decision: 'requested', device: key.deviceName }, ask.requester)
    let outcome: Awaited<ReturnType<GatePhone['call']>>
    try {
      outcome = await phone.call(key.deviceId, PHONE_CONFIRM_TOOL, { payload: pending.text })
    } catch (error) {
      this.nonces.drop(pending.request.nonce)
      return refuse('offline', `The phone could not be asked (${error instanceof Error ? error.message : String(error)}).`, true, key.deviceName)
    }
    if (!outcome.ok || outcome.state !== 'done') {
      this.nonces.drop(pending.request.nonce)
      return refuse(outcome.state === 'waiting' ? 'offline' : 'refused', `His phone did not answer (${outcome.text.slice(0, 160)}).`, true, key.deviceName)
    }
    const answer = parsePhoneAnswer(outcome.text)
    if (answer.decision !== 'approved') {
      this.nonces.drop(pending.request.nonce)
      if (answer.decision === 'declined') {
        this.vault.logGate(ask.itemId, 'gate-denied', { ...base, decision: 'denied', reason: answer.reason, device: key.deviceName }, ask.requester)
        return { error: `He said no on his phone (${answer.reason}). The value was not used.` }
      }
      return refuse(answer.decision === 'expired' ? 'expired' : 'refused', answer.reason, false, key.deviceName)
    }
    if (answer.nonce !== pending.request.nonce) {
      this.nonces.drop(pending.request.nonce)
      return refuse('refused', 'The phone answered a different request.', false, key.deviceName)
    }
    const checked = this.nonces.consume(answer.nonce, answer.signature, pending.request)
    if ('error' in checked) return refuse(checked.expired === true ? 'expired' : 'refused', checked.error, false, key.deviceName)
    this.vault.logGate(ask.itemId, 'gate-granted', { ...base, decision: 'granted', device: key.deviceName }, ask.requester)
    const { fields: _f, ...detail } = base
    return { entry: { itemId: ask.itemId, fields: new Set(ask.fields), used: new Set(), expiresAt: pending.request.expiresAt, detail: { ...detail, device: key.deviceName } } }
  }
}

/**
 * His remove-lock fingerprint for one item: a kind 'unlock' request, signed after a sheet that says "Remove the lock".
 * Reached only from Settings > Vault (vault/ipc.ts). The proof goes to VaultStore.unlock(), which checks it again.
 */
export async function confirmUnlock(
  gate: { vault: GateVault; phone: () => GatePhone | null; nonces?: GateNonces },
  item: { id: string; name: string },
): Promise<{ text: string; signature: string; deviceId: string }> {
  const nonces = gate.nonces ?? processGateNonces
  const keys = gate.vault.gateKeys()
  if (keys.length === 0) throw new Error('No phone is set up to confirm. Set one up below first.')
  const phone = gate.phone()
  if (phone === null) throw new Error('Devices is off, so your phone cannot confirm.')
  const key = keys.find((k) => phone.online(k.deviceId))
  if (key === undefined) throw new Error('Your phone is offline. Open the Agent app on it and try again.')
  const pending = nonces.issue({ kind: 'unlock', itemId: item.id, itemName: item.name, fields: [], action: 'remove-lock', host: '', merchant: '', amount: '', currency: '', purpose: '', requester: 'person' }, key)
  const outcome = await phone.call(key.deviceId, PHONE_CONFIRM_TOOL, { payload: pending.text })
  if (!outcome.ok || outcome.state !== 'done') {
    nonces.drop(pending.request.nonce)
    throw new Error(`Your phone did not answer (${outcome.text.slice(0, 160)}).`)
  }
  const answer = parsePhoneAnswer(outcome.text)
  if (answer.decision !== 'approved') {
    nonces.drop(pending.request.nonce)
    throw new Error(`The lock stays on: ${answer.reason}`)
  }
  const checked = nonces.consume(answer.nonce, answer.signature, pending.request)
  if ('error' in checked) throw new Error(checked.error)
  return { text: pending.text, signature: answer.signature, deviceId: key.deviceId }
}

/** One process-wide set of pending nonces: a signature is good once, here, and nowhere else. */
export const processGateNonces = new GateNonces()

/**
 * A command or path that reaches the app's own secret store (the encrypted vault file, its key, the secrets folder).
 * No agent tool may touch it: editing it is a way around the lock. Best effort on text (docs/vault-card-gate.md,
 * residual risks): a process running as the same user can still read the encrypted store.
 */
const SECRET_STORE = /(?:^|[\\/\s'"=])(?:vault\.secret|secrets\.key)\b|[\\/]secrets[\\/]|agent-node[\\/]+(?:data[\\/]+)?secrets\b|[\\/]agent[\\/]+secrets\b/i

export function touchesSecretStore(text: string): boolean {
  return SECRET_STORE.test(text)
}

export const SECRET_STORE_REFUSAL = "Refused: that reaches the app's own secret store (the Vault file and its key). No agent may read or change it; the Vault is used only through placeholders and the vault tools."
