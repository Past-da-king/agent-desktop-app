import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { expect, it } from 'vitest'

import { HandlerRegistry } from '../src/main/devices/registry'
import { callAllowed } from '../src/main/devices/rpc'
import type { DeviceRole, MessageOrigin } from '../src/main/devices/types'
import { registerVaultIpc } from '../src/main/vault/ipc'
import { VaultStore } from '../src/main/vault/store'
import { totpAt, totpImportLinks, parseTotp } from '../src/main/vault/totp'

it('matches RFC 6238 Appendix B for all three HMAC algorithms', () => {
  const values = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ] as const
  const algorithms = ['SHA1', 'SHA256', 'SHA512'] as const
  algorithms.forEach((algorithm, index) => {
    const size = [20, 32, 64][index]!
    const secret = Buffer.from('1234567890'.repeat(7).slice(0, size))
    for (const [seconds, ...expected] of values) {
      expect(totpAt({ secret, algorithm, digits: 8, period: 30, issuer: '', account: '' }, seconds * 1000).code)
        .toBe(expected[index])
    }
  })
})

it('decodes all supported TOTP records in a Google Authenticator export', () => {
  const record = (name: string, digits: number) => {
    const account = Buffer.from(name)
    const secret = randomBytes(20)
    const body = Buffer.concat([Buffer.from([10, secret.length]), secret, Buffer.from([18, account.length]), account,
      Buffer.from([32, 2, 40, digits, 48, 2])])
    return Buffer.concat([Buffer.from([10, body.length]), body])
  }
  const exportData = Buffer.concat([record('One', 1), record('Two', 2)]).toString('base64')
  const results = totpImportLinks('otpauth-migration://offline?data=' + encodeURIComponent(exportData)).map(parseTotp)
  expect(results.map(({ account, digits, algorithm }) => ({ account, digits, algorithm }))).toEqual([
    { account: 'One', digits: 6, algorithm: 'SHA256' },
    { account: 'Two', digits: 8, algorithm: 'SHA256' },
  ])
})

it('requires a paired phone, approved P-256 enrollment and fresh proof for locked accounts and removal', async () => {
  const secrets = new Map<string, string>()
  const vault = new VaultStore({ get: key => secrets.get(key) ?? null, set: (key, value) => { secrets.set(key, value) },
    delete: key => { secrets.delete(key) } })
  const registry = new HandlerRegistry()
  let approved = false
  registerVaultIpc({ handle: registry.record.bind(registry) }, { vault, approveAuthenticatorEnrollment: async () => approved })
  const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const deviceId = 'phone-one'
  const origin: MessageOrigin = {
    deviceId, kind: 'phone', platform: 'ios', name: 'iPhone', screenWidth: 390, canOpenLinks: true, canReceiveFiles: true,
  }
  const roles: DeviceRole[] = ['screen']
  const paired = { deviceId, origin: () => origin, open: true, roles }
  const call = (action: string, params = {}, session = paired) =>
    callAllowed(registry, new Map(), session, 'vault.totp.' + action, [params])
  const prove = async (action: string, args = {}) => {
    const result = await call(action, args) as { challenge: string }
    const challenge = result.challenge
    const { nonce } = JSON.parse(challenge.slice(challenge.indexOf('\n') + 1)) as { nonce: string }
    return { ...args, nonce, signature: sign('sha256', Buffer.from(challenge), phone.privateKey).toString('base64') }
  }
  await expect(call('list', { paired: true }, { ...paired, roles: [] })).rejects.toThrow()
  await expect(call('list', { paired: true }, { ...paired, open: false })).rejects.toThrow()
  await expect(call('list', { paired: true })).resolves.toEqual([])
  await expect(call('list')).resolves.toEqual({ needsEnrolment: true })
  const enrol = async () => call('enrol', { ...await prove('enrol'),
    publicKey: phone.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
  await expect(enrol()).rejects.toThrow(/not approved/)
  approved = true
  await expect(enrol()).resolves.toEqual({ enrolled: true })
  expect(vault.gateKeys()).toEqual([])
  const proof = await prove('list')
  await expect(call('list', proof)).resolves.toEqual([])
  await expect(call('list', proof)).rejects.toThrow()
  const session = proof.nonce
  const seed = [...randomBytes(32)].map(value => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[value % 32]).join('')
  const uri = 'otpauth://totp/Example:Account?issuer=Example&secret=' + seed
  const { ref, name } = await call('add', { paired: true, uri }, {
    ...paired, deviceId: 'unenrolled-phone',
  }) as { ref: string; name: string }
  const hit = vault.resolve(ref, 'totp')
  expect(hit).toMatchObject({ value: expect.stringMatching(/^\d{6}$/) })
  const rows = await call('list', { session })
  expect(rows).toEqual([{ id: vault.list()[0]!.id, ref, name, issuer: 'Example', account: 'Account', code: 'value' in hit ? hit.value : '',
    period: 30, remaining_s: expect.any(Number), digits: 6 }])
  expect(JSON.stringify(rows)).not.toContain(seed)
  const before = Date.now()
  const pairedRows = await call('list', { paired: true }) as Array<{ next_code: string }>
  const after = Date.now()
  expect(pairedRows).toMatchObject([{ ref, remaining_s: expect.any(Number) }])
  expect([before, after].map(now => totpAt(parseTotp(uri), now + 30_000).code)).toContain(pairedRows[0]?.next_code)
  expect(JSON.stringify(pairedRows)).not.toContain(seed)
  const id = vault.list()[0]!.id
  // Real-world login already holding other fields: removal must leave them intact.
  vault.save({ id, name, fields: { password: randomBytes(24).toString('hex') } })
  vault.lock(id, 'test')
  await expect(call('list', { session })).resolves.toMatchObject([{ ref, code: '' }])
  await expect(call('list', { paired: true })).resolves.toMatchObject([{ ref, code: '', next_code: '' }])
  await expect(call('list', { paired: true, ref })).resolves.toHaveProperty('challenge')
  const locked = await prove('list', { ref })
  await expect(call('list', locked)).resolves.toMatchObject([{ ref, code: expect.stringMatching(/^\d{6}$/) }])
  await expect(call('list', locked)).rejects.toThrow()
  const removal = await prove('remove', { ref })
  await expect(call('remove', removal)).resolves.toEqual({ ref })
  expect(vault.get(id)?.fields).toEqual(['password'])
  await expect(call('list', { session })).resolves.toEqual([])
})
