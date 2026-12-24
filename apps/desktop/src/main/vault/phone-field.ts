import type { WireEvent } from '../devices/registry'
import { GateNonces, gateGrants } from './card-gate'
import type { VaultStore } from './store'

// Only the authenticated RPC path supplies a WireEvent. The two roles are checked
// on every round trip by rpc-policy. Never export the local window's person bypass.
export function phoneFieldHandler(vault: VaultStore) {
  const challenges = new GateNonces()
  return (event: unknown, id: unknown, field: unknown, action: unknown, nonce?: unknown, signature?: unknown) => {
    const wire = (event as WireEvent | undefined)?.wire
    const denied = new Error('Vault field unavailable.')
    if (!wire?.isOpen?.()) throw denied
    const { platform, kind } = wire.origin
    if ((platform !== 'android' && platform !== 'ios') || (kind !== 'phone' && kind !== 'tablet')) throw denied
    if (typeof id !== 'string' || !/^v_[a-f0-9]{4,24}$/.test(id) || typeof field !== 'string' ||
      (field !== '' && !/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(field)) || (action !== 'reveal' && action !== 'copy')) throw denied
    const target = vault.locate(id, field || undefined)
    if ('error' in target || target.itemId !== id || target.payment || !vault.get(id)?.fields.includes(target.field) && target.field !== 'username') throw denied
    const requester = 'phone:' + wire.deviceId
    const read = () => {
      const hit = vault.resolve(id, target.field)
      if ('error' in hit || hit.item.id !== id || typeof hit.value !== 'string') throw denied
      vault.log(id, action, requester)
      return { value: hit.value }
    }
    if (!target.gated && nonce === undefined && signature === undefined) return read()
    const key = vault.gateKeys().find(k => k.deviceId === wire.deviceId)
    if (!key) return { needsEnrolment: true }
    const detail = { action, host: platform === 'ios' ? 'iOS' : 'Android', requester, fields: [target.field], device: key.deviceName }
    if (nonce === undefined && signature === undefined) {
      const pending = challenges.issue({ kind: 'use', itemId: id, itemName: target.name, fields: detail.fields,
        action, host: detail.host, requester, merchant: '', currency: '', amount: '', purpose: '' }, key)
      vault.logGate(id, 'gate-request', { ...detail, decision: 'requested' }, requester)
      return { challenge: pending.text }
    }
    if (typeof nonce !== 'string' || typeof signature !== 'string' || signature.length > 256) throw denied
    const checked = challenges.consume(nonce, signature)
    if ('error' in checked) throw denied
    const { request, key: enrolled } = checked.pending
    if (enrolled.publicKey !== key.publicKey || enrolled.deviceId !== wire.deviceId || request.itemId !== id ||
        request.action !== action || request.fields[0] !== target.field || request.itemName !== target.name) throw denied
    vault.logGate(id, 'gate-granted', { ...detail, decision: 'granted' }, requester)
    if (target.field === 'totp') {
      const current = vault.authenticatorDetails(id, Date.now(), false)
      if (!current?.code) throw denied
      vault.logGate(id, 'gate-use', { ...detail, decision: 'used' }, requester)
      vault.log(id, action, requester)
      return { value: current.code }
    }
    const entry = { itemId: id, fields: new Set(detail.fields), used: new Set<string>(), expiresAt: request.expiresAt, detail }
    return gateGrants.run({ entries: [entry], closed: false }, read)
  }
}
