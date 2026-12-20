import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { Apns, payloadOf, providerToken, pushOf } from '../src/main/devices/apns'

const NOW = 1_800_000_000_000
const agentRow = { id: 'r1', kind: 'agent', text: 'Done, it is live.', meta: '{}', createdAt: NOW - 1000 }

describe('apns', () => {
  it('pushes a reply to him, an open card, and nothing else', () => {
    expect(pushOf(agentRow, NOW)).toEqual({ kind: 'reply', rowId: 'r1' })
    expect(pushOf({ ...agentRow, kind: 'user' }, NOW)).toBeNull()
    expect(pushOf({ ...agentRow, meta: JSON.stringify({ visibility: 'background' }) }, NOW)).toBeNull()
    expect(pushOf({ id: 'q1', kind: 'question', text: '?', meta: '{}', createdAt: NOW }, NOW)?.kind).toBe('question')
    expect(pushOf({ id: 'q2', kind: 'question', text: '?', meta: JSON.stringify({ answer: 'yes', closedAt: 5 }), createdAt: NOW }, NOW)).toBeNull()
  })
  it('keeps the words out of the payload and collapses on the local notification id', () => {
    const { body, collapseId } = payloadOf({ kind: 'reply', rowId: 'abc' })
    expect(body).not.toContain('live')
    expect(collapseId).toBe('bg.reply.abc')
    expect(JSON.parse(body).aps['content-available']).toBe(1)
  })
  it('signs a verifiable ES256 token', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwt = providerToken(privateKey, 'KEYID12345', 1_800_000_000)
    const [h, c, s] = jwt.split('.') as [string, string, string]
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEYID12345' })
    expect(JSON.parse(Buffer.from(c, 'base64url').toString()).iss).toBe('92Y3PV8W6F')
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true)
  })
  it('registers a token, posts to APNs once per row and retries the other environment', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const calls: Array<{ env: string; headers: Record<string, string> }> = []
    const apns = new Apns({
      host: { addRpc: () => undefined, factsOf: () => null },
      store: { onChange: () => () => undefined, get: async () => null },
      credentials: () => ({ p8, keyId: 'KEYID12345' }),
      dir: mkdtempSync(join(tmpdir(), 'apns-')),
      log: () => undefined,
      now: () => NOW,
      post: async (env, _t, headers) => {
        calls.push({ env, headers })
        return env === 'production' ? { status: 400, apnsId: '', reason: 'BadDeviceToken' } : { status: 200, apnsId: 'ID-1', reason: '' }
      },
    })
    expect(() => apns.register('d1', ['nothex'])).toThrow()
    apns.register('d1', ['ab'.repeat(32), 'production'])
    const first = await apns.push({ kind: 'reply', rowId: 'r1' })
    expect(first[0]).toMatchObject({ status: 200, env: 'sandbox', apnsId: 'ID-1' })
    expect(await apns.push({ kind: 'reply', rowId: 'r1' })).toEqual([])
    expect(calls[0]?.headers['apns-topic']).toBe('com.past9.agent.ios')
    expect(calls[0]?.headers['apns-collapse-id']).toBe('bg.reply.r1')
    expect(calls[0]?.headers.authorization).toMatch(/^bearer ey/)
  })
})
