import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { createDecipheriv } from 'node:crypto'
import { Apns, payloadOf, previewOf, providerToken, pushOf, sealPreview } from '../src/main/devices/apns'

const NOW = 1_800_000_000_000
const agentRow = { id: 'r1', kind: 'agent', text: 'Done, it is live.', meta: '{}', createdAt: NOW - 1000 }

const VECTOR = 'oKGio6SlpqeoqaqrnToID3/pStYMBKX/JRji5FLoPGD+2DtM9X0G6hbdECOv2JwSqEm6FQKmSO3bE411jw=='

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
      paired: () => true,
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
  it('seals the preview with AES-256-GCM: shared vector the Swift extension must open', () => {
    const key = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
    const nonce = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaab', 'hex')
    const enc = sealPreview(key, 'Hina', 'Deploy is live', nonce)
    expect(enc).toBe(VECTOR)
    const raw = Buffer.from(enc, 'base64')
    const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    d.setAuthTag(raw.subarray(raw.length - 16))
    expect(JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString())).toEqual({ t: 'Hina', b: 'Deploy is live' })
  })
  it('puts enc and mutable-content in the payload only when there is a key and words, and never the words in the clear', () => {
    const key = Buffer.alloc(32, 7)
    const withKey = JSON.parse(payloadOf({ kind: 'reply', rowId: 'a', preview: 'Secret words' }, key).body)
    expect(typeof withKey.enc).toBe('string')
    expect(withKey.aps['mutable-content']).toBe(1)
    expect(withKey.aps.alert.body).toBe('New message')
    expect(JSON.stringify(withKey)).not.toContain('Secret')
    expect(JSON.parse(payloadOf({ kind: 'reply', rowId: 'a', preview: 'x' }).body).enc).toBeUndefined()
    expect(JSON.parse(payloadOf({ kind: 'reply', rowId: 'a' }, key).body).enc).toBeUndefined()
  })
  it('strips markdown and OpenUI fences from the preview and cuts at 180', () => {
    expect(previewOf('## Done\n**It** is [live](http://x.y).\n```openui-lang\nTable()\n```\nBye')).toBe('Done It is live. Bye')
    expect(previewOf('a'.repeat(300)).length).toBe(180)
  })
  it('stores the key from push.register and sends enc', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const bodies: string[] = []
    const apns = new Apns({
      host: { addRpc: () => undefined, factsOf: () => null },
      store: { onChange: () => () => undefined, get: async () => null },
      paired: () => true,
      credentials: () => ({ p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keyId: 'KEYID12345' }),
      dir: mkdtempSync(join(tmpdir(), 'apns-')),
      log: () => undefined,
      now: () => NOW,
      post: async (_e, _t, _h, body) => {
        bodies.push(body)
        return { status: 200, apnsId: 'I', reason: '' }
      },
    })
    apns.register('d1', ['ab'.repeat(32), 'production', 'com.past9.agent.ios', Buffer.alloc(32, 1).toString('base64')])
    await apns.push({ kind: 'reply', rowId: 'r9', preview: 'Hello there' })
    expect(JSON.parse(bodies[0] as string).enc).toBeTruthy()
  })
  it('pushes only to devices that are still paired', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const tokens: string[] = []
    const paired = new Set(['kept', 'gone'])
    const apns = new Apns({
      host: { addRpc: () => undefined, factsOf: () => null },
      store: { onChange: () => () => undefined, get: async () => null },
      paired: (id) => paired.has(id),
      credentials: () => ({ p8, keyId: 'KEYID12345' }),
      dir: mkdtempSync(join(tmpdir(), 'apns-')),
      log: () => undefined,
      now: () => NOW,
      post: async (_env, token) => {
        tokens.push(token)
        return { status: 200, apnsId: 'ID', reason: '' }
      },
    })
    apns.register('kept', ['aa'.repeat(32), 'production'])
    apns.register('gone', ['bb'.repeat(32), 'production'])
    paired.delete('gone')
    await apns.push({ kind: 'reply', rowId: 'r9' })
    expect(tokens).toEqual(['aa'.repeat(32)])
  })
})
