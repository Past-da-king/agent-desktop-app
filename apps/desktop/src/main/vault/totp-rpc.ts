import { randomBytes } from 'node:crypto'
import { canonicalEnrolText, GateNonces, isP256Key, isPaymentCard, keyCode, verifyGateSignature } from './card-gate'
import type { WireEvent } from '../devices/registry'
import type { VaultStore } from './store'
import { totpImportLinks, parseTotp } from './totp'

type Action = 'enrol' | 'list' | 'add' | 'remove' | 'rename'

export function totpHandlers(
  vault: VaultStore,
  approveEnrollment?: (summary: string, details: string, deviceId: string) => Promise<boolean>,
) {
  const enrolments = new Map<string, { deviceId: string; nonce: string; issuedAt: number }>()
  const challenges = new GateNonces()
  const sessions = new Map<string, { nonce: string; key: string; expiresAt: number }>()
  const eligible = () => vault.list().filter(item =>
    (item.kind === 'login' || item.kind === 'token') && item.fields.includes('totp') && !isPaymentCard(item))

  return (action: Action) => async (event: unknown, raw?: unknown) => {
    const wire = (event as WireEvent | undefined)?.wire
    if (!wire?.isOpen?.() || !['android', 'ios'].includes(wire.origin.platform ?? '') ||
        !['phone', 'tablet'].includes(wire.origin.kind)) throw new Error('Authenticator requires a paired phone.')
    const params = (raw ?? {}) as Record<string, unknown>
    const key = vault.authenticatorKey(wire.deviceId)
    if (action === 'enrol') {
      if (key) throw new Error('This phone already has an Authenticator key.')
      if (params.nonce === undefined) {
        const request = { deviceId: wire.deviceId, nonce: randomBytes(16).toString('base64url'), issuedAt: Date.now() }
        enrolments.set(wire.deviceId, request)
        return { challenge: canonicalEnrolText(request) }
      }
      const request = enrolments.get(wire.deviceId)
      enrolments.delete(wire.deviceId)
      const { publicKey, signature } = params
      if (!request || request.nonce !== params.nonce || Date.now() - request.issuedAt > 120_000 ||
          typeof publicKey !== 'string' || publicKey.length > 256 || !isP256Key(publicKey) ||
          typeof signature !== 'string' || signature.length > 256 ||
          !verifyGateSignature(publicKey, canonicalEnrolText(request), signature)) {
        throw new Error('Invalid Authenticator enrollment proof.')
      }
      const platform = wire.origin.platform === 'ios' ? 'iPhone' : 'Android'
      const approved = await approveEnrollment?.(`Enroll ${platform} in Authenticator`,
        `Approve only if you just enrolled this phone and its setup code is ${keyCode(publicKey)}.`, wire.deviceId)
      if (!approved || !wire.isOpen()) throw new Error('Authenticator enrollment was not approved.')
      vault.setAuthenticatorKey(wire.deviceId, platform, publicKey)
      return { enrolled: true }
    }
    const pairedList = action === 'list' && params.paired === true && params.ref === undefined
    const pairedAdd = action === 'add' && params.paired === true
    if (!key && !pairedList && !pairedAdd) return { needsEnrolment: true }
    const items = eligible()
    const target = items.find(item => item.ref === params.ref)
    if ((params.ref !== undefined || action === 'remove' || action === 'rename') && !target) {
      throw new Error('Authenticator account unavailable.')
    }
    const actor = 'phone:' + wire.deviceId
    const name = action === 'rename' && typeof params.name === 'string' ? params.name.trim() : ''
    if (action === 'rename' && (!name || name.length > 200)) throw new Error('Enter an account name.')
    const itemId = target?.id ?? 'authenticator'
    const revision = target ? String(target.updatedAt) : ''
    const itemName = target?.name ?? 'Authenticator'
    const render = (ref?: string) => {
      const now = Date.now()
      return items.filter(item => ref === undefined || item.ref === ref).flatMap(item => {
        const locked = vault.gated(item.id) && ref === undefined
        const details = vault.authenticatorDetails(item.id, now, locked, pairedList)
        if (!details) return []
        return [{ id: item.id, ref: item.ref, name: item.name, ...details }]
      })
    }

    const session = sessions.get(wire.deviceId)
    const unlocked = session && session.expiresAt > Date.now() && session.key === key?.publicKey && params.session === session.nonce
    if (pairedList || (action === 'list' && target === undefined && unlocked)) return render()
    if (action === 'add') {
      if (!pairedAdd && !unlocked) throw new Error('Unlock Authenticator before adding an account.')
      const links = totpImportLinks(params.uri)
      const added = links.map(uri => {
        const config = parseTotp(uri)
        const accountName = [config.issuer, config.account].filter(Boolean).join(' · ').slice(0, 200) || 'Authenticator'
        const item = vault.save({
          name: accountName, kind: config.account ? 'login' : 'token', username: config.account,
          tags: ['2fa', 'authenticator', ...(config.issuer ? [config.issuer] : [])],
          source: 'authenticator', fields: { totp: uri },
        }, actor)
        return { ref: item.ref, name: item.name }
      })
      return added.length === 1 ? added[0] : added
    }

    if (!key) return { needsEnrolment: true }
    const proofAction = action === 'list' ? 'authenticator-list' : `authenticator-${action}`
    const purpose = action === 'rename' ? name : revision
    if (params.nonce === undefined && params.signature === undefined) {
      return { challenge: challenges.issue({
        kind: 'use', itemId, itemName, fields: ['totp'], action: proofAction, host: 'Authenticator',
        requester: actor, merchant: '', currency: '', amount: '', purpose,
      }, key).text }
    }
    if (typeof params.nonce !== 'string' || typeof params.signature !== 'string' || params.signature.length > 256) {
      throw new Error('Invalid Authenticator fingerprint proof.')
    }
    const proof = challenges.consume(params.nonce, params.signature)
    if ('error' in proof) throw new Error(proof.error)
    const request = proof.pending.request
    if (proof.pending.key.deviceId !== wire.deviceId || proof.pending.key.publicKey !== key.publicKey ||
        request.requester !== actor || request.itemId !== itemId || request.itemName !== itemName ||
        request.action !== proofAction || request.purpose !== purpose) throw new Error('Fingerprint proof is for another request.')
    if (action === 'list') {
      if (target === undefined) sessions.set(wire.deviceId, { nonce: params.nonce, key: key.publicKey, expiresAt: Date.now() + 300_000 })
      else vault.log(target.id, 'reveal', actor)
      return render(target?.ref)
    }
    if (!target) throw new Error('Authenticator account unavailable.')
    if (action === 'rename') {
      vault.save({ id: target.id, name }, 'person')
      return { ref: target.ref, name }
    }
    if (target.source === 'authenticator' && target.fields.length === 1) vault.remove(target.id, 'person')
    else vault.save({ id: target.id, name: target.name, fields: { totp: '' } }, 'person')
    return { ref: target.ref }
  }
}
