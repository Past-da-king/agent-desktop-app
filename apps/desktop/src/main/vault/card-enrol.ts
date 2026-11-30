/**
 * Setting up a phone to confirm card uses (docs/vault-card-gate.md). Only the person's own window starts and finishes
 * it (vault/ipc.ts): no agent tool, app action or paired device can reach these steps.
 *
 *   1. start: the phone makes a Keystore key that signs only after a strong biometric, and signs our fresh challenge
 *      with it after his fingerprint. We check that signature and keep the key as PENDING, with a six-digit code.
 *   2. confirm: he sees the same code on the phone and in Settings and presses "Codes match". Only then is the key
 *      kept, inside the encrypted vault file. A forged answer would carry a different key, so a different code.
 */
import { randomBytes } from 'node:crypto'

import type { VaultCardPhone } from '@agent/core'

import { PHONE_ENROL_TOOL, canonicalEnrolText, checkEnrolAnswer, keyCode, type GatePhone } from './card-gate'
import type { VaultStore } from './store'

const PENDING_MS = 10 * 60_000

interface Pending {
  deviceId: string
  deviceName: string
  publicKey: string
  code: string
  at: number
}

export class CardEnrolment {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly vault: VaultStore,
    private readonly phone: () => (GatePhone & { nameOf(deviceId: string): Promise<string> }) | null,
    private readonly now: () => number = Date.now,
  ) {}

  async start(deviceId: string): Promise<{ pendingId: string; deviceName: string; code: string }> {
    const phone = this.phone()
    if (phone === null) throw new Error('Devices is off, so no phone can be set up.')
    if (!phone.online(deviceId)) throw new Error('That phone is not connected right now. Open the Agent app on it and try again.')
    const challenge = { deviceId, nonce: randomBytes(16).toString('base64url'), issuedAt: this.now() }
    const outcome = await phone.call(deviceId, PHONE_ENROL_TOOL, { challenge: canonicalEnrolText(challenge) })
    if (!outcome.ok || outcome.state !== 'done') throw new Error(`The phone did not finish setting up (${outcome.text.slice(0, 160)}).`)
    const checked = checkEnrolAnswer(outcome.text, challenge)
    if ('error' in checked) throw new Error(checked.error)
    const pendingId = randomBytes(9).toString('base64url')
    const deviceName = await phone.nameOf(deviceId).catch(() => 'Phone')
    const code = keyCode(checked.publicKey)
    this.pending.set(pendingId, { deviceId, deviceName, publicKey: checked.publicKey, code, at: this.now() })
    return { pendingId, deviceName, code }
  }

  confirm(pendingId: string): VaultCardPhone {
    const p = this.pending.get(pendingId)
    this.pending.delete(pendingId)
    if (p === undefined || this.now() - p.at > PENDING_MS) throw new Error('That set-up has expired. Start again.')
    return this.vault.setCardKey({ deviceId: p.deviceId, deviceName: p.deviceName, publicKey: p.publicKey }, 'person')
  }
}
