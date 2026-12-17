import { generateKeyPairSync, sign } from 'node:crypto'
import { expect, it } from 'vitest'

import { HandlerRegistry } from '../src/main/devices/registry'
import { callAllowed } from '../src/main/devices/rpc'
import type { DeviceRole, MessageOrigin } from '../src/main/devices/types'
import { registerVaultIpc } from '../src/main/vault/ipc'
import { VaultStore } from '../src/main/vault/store'

it('lists logins without passwords and reveals only to an enrolled phone with a fresh signed proof', async () => {
  const secrets = new Map<string, string>()
  const vault = new VaultStore({ get: key => secrets.get(key) ?? null, set: (key, value) => { secrets.set(key, value) },
    delete: key => { secrets.delete(key) } })
  const registry = new HandlerRegistry()
  registerVaultIpc({ handle: registry.record.bind(registry) }, { vault, approveAuthenticatorEnrollment: async () => true })
  const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const origin: MessageOrigin = {
    deviceId: 'phone-one', kind: 'phone', platform: 'android', name: 'A35', screenWidth: 390, canOpenLinks: true, canReceiveFiles: true,
  }
  const roles: DeviceRole[] = ['screen']
  const paired = { deviceId: 'phone-one', origin: () => origin, open: true, roles }
  const call = (method: string, params = {}, session = paired) => callAllowed(registry, new Map(), session, method, [params])
  const prove = async (method: string, args = {}) => {
    const { challenge } = await call(method, args) as { challenge: string }
    const { nonce } = JSON.parse(challenge.slice(challenge.indexOf('\n') + 1)) as { nonce: string }
    return { ...args, nonce, signature: sign('sha256', Buffer.from(challenge), phone.privateKey).toString('base64') }
  }
  const password = 'S3cret-pass-' + Date.now()
  const login = vault.save({ name: 'GitHub', kind: 'login', username: 'ayanda', url: 'https://github.com/login', fields: { password } })
  vault.save({ name: 'Card', kind: 'login', tags: ['payment-card'], fields: { password: 'x'.repeat(10) } })

  const rows = await call('vault.login.list')
  expect(rows).toMatchObject([{ id: login.id, name: 'GitHub', host: 'github.com', username: 'ayanda', hasPassword: true, locked: false }])
  expect(JSON.stringify(rows)).not.toContain(password)
  await expect(call('vault.login.list', {}, { ...paired, roles: [] })).rejects.toThrow()

  // Paired but not enrolled: no password.
  await expect(call('vault.login.reveal', { id: login.id })).resolves.toEqual({ needsEnrolment: true })
  await call('vault.totp.enrol', { ...await prove('vault.totp.enrol'),
    publicKey: phone.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })

  const proof = await prove('vault.login.reveal', { id: login.id })
  await expect(call('vault.login.reveal', { ...proof, signature: Buffer.alloc(64).toString('base64') })).rejects.toThrow()
  const fresh = await prove('vault.login.reveal', { id: login.id })
  await expect(call('vault.login.reveal', fresh)).resolves.toEqual({ id: login.id, password })
  await expect(call('vault.login.reveal', fresh)).rejects.toThrow()

  // A biometric-locked login keeps its lock: an Authenticator-only key may not open it.
  vault.lock(login.id, 'test')
  await expect(call('vault.login.reveal', { id: login.id })).rejects.toThrow(/locked/)
})
