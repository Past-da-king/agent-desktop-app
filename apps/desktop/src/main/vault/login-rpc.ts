import { GateNonces, isGated, isPaymentCard } from './card-gate'
import type { WireEvent } from '../devices/registry'
import type { VaultStore } from './store'

type Action = 'list' | 'reveal'

/**
 * The Passwords tab of the phone Authenticator.
 * list: saved logins only (id, name, host, username), never a password, for a paired phone.
 * reveal: one password, only to a phone ENROLLED in the Authenticator (its Keystore / Secure Enclave key) and only
 * after a fresh fingerprint: the phone signs this exact one-use challenge with its biometric-bound key.
 * A biometric-locked or ask-every-time login keeps its lock: only the phone enrolled for card confirmation may sign it.
 * Payment cards never appear. Passwords are never logged; the audit records the reveal only.
 */
export function loginHandlers(vault: VaultStore) {
  const challenges = new GateNonces()
  const logins = () => vault.list().filter(item => item.kind === 'login' && !isPaymentCard(item))

  return (action: Action) => async (event: unknown, raw?: unknown) => {
    const wire = (event as WireEvent | undefined)?.wire
    if (!wire?.isOpen?.() || !['android', 'ios'].includes(wire.origin.platform ?? '') ||
        !['phone', 'tablet'].includes(wire.origin.kind)) throw new Error('Passwords require a paired phone.')
    const params = (raw ?? {}) as Record<string, unknown>
    const items = logins()

    if (action === 'list') {
      return items
        .map(item => ({
          id: item.id,
          ref: item.ref,
          name: item.name,
          host: item.hosts[0] ?? '',
          username: item.username ?? '',
          hasPassword: item.fields.includes('password'),
          hasTotp: item.fields.includes('totp'),
          locked: isGated(item),
          updatedAt: item.updatedAt,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    }

    const key = vault.authenticatorKey(wire.deviceId)
    if (!key) return { needsEnrolment: true }
    const target = items.find(item => item.id === params.id)
    if (!target || !target.fields.includes('password')) throw new Error('That login has no saved password.')
    const locked = isGated(target)
    if (locked && !vault.gateKeys().some(k => k.deviceId === wire.deviceId && k.publicKey === key.publicKey)) {
      throw new Error('This login is locked. Confirm it on the phone enrolled for card confirmation.')
    }
    const actor = 'phone:' + wire.deviceId
    const expect = {
      kind: 'use' as const, itemId: target.id, itemName: target.name, fields: ['password'], action: 'passwords-reveal',
      host: target.hosts[0] ?? 'Passwords', requester: actor, merchant: '', currency: '', amount: '', purpose: String(target.updatedAt),
    }
    if (params.nonce === undefined && params.signature === undefined) {
      return { challenge: challenges.issue(expect, key, 60_000).text }
    }
    if (typeof params.nonce !== 'string' || typeof params.signature !== 'string' || params.signature.length > 256) {
      throw new Error('Invalid fingerprint proof.')
    }
    const proof = challenges.consume(params.nonce, params.signature)
    if ('error' in proof) throw new Error(proof.error)
    const request = proof.pending.request
    if (proof.pending.key.deviceId !== wire.deviceId || proof.pending.key.publicKey !== key.publicKey ||
        request.requester !== actor || request.itemId !== target.id || request.action !== expect.action ||
        request.purpose !== expect.purpose || request.kind !== 'use') throw new Error('Fingerprint proof is for another request.')
    const hit = vault.resolve(target.id, 'password', undefined, { person: true })
    if ('error' in hit) throw new Error(hit.error)
    vault.log(target.id, 'reveal', actor)
    return { id: target.id, password: hit.value }
  }
}
