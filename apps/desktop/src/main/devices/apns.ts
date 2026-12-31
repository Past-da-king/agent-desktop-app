/**
 * iPhone push (APNs), 20 Dec 2026. iOS suspends an app that is closed, so its link to this node cannot stay open and
 * Ayanda missed replies. Apple's own push service is the one thing allowed in that path (no other third party).
 *
 * - The iPhone app registers its token over the paired link: RPC `push.register(token, env, bundleId)` (env is
 *   'sandbox' for a development build, 'production' for TestFlight / App Store). Tokens are kept in
 *   `<userData>/devices/apns-tokens.json` (0600), one per paired device.
 * - A reply to him, an approval or question still waiting, is pushed to every registered iPhone. The payload is
 *   generic ("New message"), with the real words as an AES-256-GCM blob in `enc` that only the iPhone's notification
 *   extension can open: the words never go to Apple in the clear. The app fetches the rows from this node when it opens or
 *   wakes (data.list / data.since) and posts the real text as a local notification with the same identifier (the
 *   apns-collapse-id), which replaces the generic one.
 * - The signing key comes from the Vault (items `apns-hina-agent` (the .p8) and `apns-hina-agent-keyid`), read on each
 *   use and never kept on disk or in the environment. Without it nothing is sent and nothing fails.
 */
import { createCipheriv, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { connect, type ClientHttp2Session } from 'node:http2'
import { dirname, join } from 'node:path'

import type { DataChange } from '@agent/core'

import { isOpenCard } from '../../shared/device-list'
import { copyWakeOf, replyWakeOf, type ReplyWakeDeps } from './reply-wake'

export const APNS_TEAM = '92Y3PV8W6F'
export const APNS_TOPIC = 'com.past9.agent.ios'
export const PUSH_REGISTER = 'push.register'
export const PUSH_UNREGISTER = 'push.unregister'
export const PUSH_TEST = 'push.test'
export const PUSH_STATUS = 'push.status'

export type ApnsEnv = 'sandbox' | 'production'

export interface PushItem {
  kind: 'reply' | 'approval' | 'question'
  rowId: string
  /** Plain words for the lock screen. Only ever leaves this node encrypted (see sealPreview). */
  preview?: string
  /** The chat the row is in; the main one when left out. */
  chat?: string
}

interface RowLike {
  id?: unknown
  kind?: unknown
  text?: unknown
  meta?: unknown
  createdAt?: unknown
}

/** What a chat row pushes, or null. Pure, for tests. A card is checked again after a pause (see startApns). */
export function pushOf(row: RowLike, now: number): PushItem | null {
  if (typeof row.id !== 'string' || row.id === '') return null
  if (row.kind === 'approval' || row.kind === 'question') {
    if (!isOpenCard({ kind: row.kind, meta: row.meta })) return null
    const at = typeof row.createdAt === 'number' ? row.createdAt : now
    if (now - at > 2 * 3_600_000) return null
    return { kind: row.kind, rowId: row.id }
  }
  const wake = replyWakeOf(row, now)
  return wake === null ? null : { kind: 'reply', rowId: wake.id }
}

/** Chat text as plain words: no code or OpenUI fences, no markdown marks, links reduced to their label, about 180 chars. */
export function previewOf(text: unknown, max = 180): string {
  if (typeof text !== 'string') return ''
  let t = text.replace(/```[\s\S]*?(```|$)/g, ' ')
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '').replace(/[*_`~|]/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  return `${t.slice(0, max - 1).trimEnd()}\u2026`
}

/** One line for a card: its first line of words, or null when there is nothing to say. */
export function cardSummaryOf(row: RowLike): string {
  return previewOf(row.text, 120)
}

/**
 * End-to-end encryption of the lock-screen words. AES-256-GCM, key = the 32 bytes the iPhone made and sent in
 * push.register (it also holds them in the App Group keychain for its notification extension). Output is base64 of
 * nonce(12) || ciphertext || tag(16), the layout of CryptoKit's AES.GCM.SealedBox.combined. The plaintext is JSON
 * {"t": title, "b": body}. Apple only ever sees this blob.
 */
export function sealPreview(key: Buffer, title: string, body: string, nonce: Buffer = randomBytes(12)): string {
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const ct = Buffer.concat([cipher.update(JSON.stringify({ t: title, b: body }), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64')
}

/** The JSON body APNs gets: generic words, the row id for the tap, content-available so the app can fetch. With a key and a preview, the real words ride along encrypted in `enc` and mutable-content lets the extension swap them in. */
export function payloadOf(item: PushItem, key?: Buffer | null): { body: string; collapseId: string } {
  const alert =
    item.kind === 'approval' ? { title: 'Approval needed', body: 'Tap to review.' }
    : item.kind === 'question' ? { title: 'Hina has a question', body: 'Tap to answer.' }
    : { title: 'Hina', body: 'New message' }
  const aps: Record<string, unknown> = {
    alert,
    sound: 'default',
    'thread-id': item.kind === 'approval' ? 'agent.approvals' : 'agent.chat',
    'content-available': 1,
  }
  if (item.kind === 'approval') aps['interruption-level'] = 'time-sensitive'
  const extra: Record<string, unknown> = {}
  if (key && key.length === 32 && item.preview) {
    aps['mutable-content'] = 1
    const title = item.kind === 'approval' ? 'Approval needed' : item.kind === 'question' ? 'Hina has a question' : 'Hina'
    extra.enc = sealPreview(key, title, item.preview)
  }
  return { body: JSON.stringify({ aps, kind: item.kind, rowId: item.rowId, chat: item.chat ?? 'main', ...extra }), collapseId: `bg.${item.kind}.${item.rowId}`.slice(0, 64) }
}

/** ES256 provider token (Apple: valid up to an hour, never refreshed more often than every 20 minutes). */
export function providerToken(key: KeyObject, keyId: string, nowSeconds: number): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = part({ alg: 'ES256', kid: keyId })
  const claims = part({ iss: APNS_TEAM, iat: nowSeconds })
  const signature = sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  return `${head}.${claims}.${signature}`
}

export interface ApnsResult {
  status: number
  apnsId: string
  reason: string
  env: ApnsEnv
}

interface Registration {
  token: string
  env: ApnsEnv
  bundle: string
  at: number
  /** base64 of the 32-byte AES key the iPhone made for the encrypted preview; absent for an older app. */
  key?: string
}

export interface ApnsDeps {
  host: {
    addRpc(name: string, method: (deviceId: string, args: unknown[]) => Promise<unknown>): void
    factsOf(deviceId: string): { platform?: string } | null
  }
  store: {
    onChange(listener: (change: DataChange) => void): () => void
    get(entity: 'chat_item', id: string): Promise<RowLike | null>
    listWhere?: ReplyWakeDeps['store']['listWhere']
  }
  /** Is this device still paired here? A device that was taken out gets nothing more. */
  paired: (deviceId: string) => boolean
  /** The signing key and its id from the Vault, or null when not set up. */
  credentials: () => { p8: string; keyId: string } | null
  dir: string
  log: (message: string, detail?: Record<string, unknown>) => void
  now?: () => number
  /** Test seam: the one network call. */
  post?: (env: ApnsEnv, token: string, headers: Record<string, string>, body: string) => Promise<{ status: number; apnsId: string; reason: string }>
}

const HOSTS: Record<ApnsEnv, string> = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' }
const CARD_PAUSE_MS = 8_000
const DEDUPE = 500

export class Apns {
  private regs: Record<string, Registration> = {}
  private readonly file: string
  private readonly sessions = new Map<ApnsEnv, ClientHttp2Session>()
  private cached: { jwt: string; at: number; keyId: string } | null = null
  private readonly sent = new Set<string>()
  private last: ApnsResult | null = null

  constructor(private readonly deps: ApnsDeps) {
    this.file = join(deps.dir, 'apns-tokens.json')
    try {
      if (existsSync(this.file)) this.regs = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Registration>
    } catch {
      this.regs = {}
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.regs), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  register(deviceId: string, args: unknown[]): { ok: true; env: ApnsEnv } {
    const token = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : ''
    if (!/^[0-9a-f]{32,200}$/.test(token)) throw new Error('That is not a push token.')
    const env: ApnsEnv = args[1] === 'sandbox' ? 'sandbox' : 'production'
    const bundle = typeof args[2] === 'string' && /^[A-Za-z0-9.-]{3,100}$/.test(args[2]) ? args[2] : APNS_TOPIC
    const raw = typeof args[3] === 'string' ? Buffer.from(args[3], 'base64') : null
    const key = raw !== null && raw.length === 32 ? raw.toString('base64') : undefined
    this.regs[deviceId] = { token, env, bundle, at: this.now(), ...(key !== undefined ? { key } : {}) }
    this.save()
    this.deps.log('apns registered', { device: deviceId, env, bundle, token: `${token.slice(0, 6)}...`, encrypted: key !== undefined })
    return { ok: true, env }
  }

  unregister(deviceId: string): boolean {
    if (this.regs[deviceId] === undefined) return false
    delete this.regs[deviceId]
    this.save()
    return true
  }

  registered(): string[] {
    return Object.keys(this.regs)
  }

  status(): { configured: boolean; devices: Array<{ device: string; env: ApnsEnv; at: number }>; last: ApnsResult | null } {
    return { configured: this.deps.credentials() !== null, devices: Object.entries(this.regs).map(([device, r]) => ({ device, env: r.env, at: r.at })), last: this.last }
  }

  private jwt(): string | null {
    const creds = this.deps.credentials()
    if (creds === null) return null
    const nowMs = this.now()
    if (this.cached !== null && this.cached.keyId === creds.keyId && nowMs - this.cached.at < 40 * 60_000) return this.cached.jwt
    try {
      const key = createPrivateKey(creds.p8.replace(/\\n/g, '\n').trim())
      const jwt = providerToken(key, creds.keyId, Math.floor(nowMs / 1000))
      this.cached = { jwt, at: nowMs, keyId: creds.keyId }
      return jwt
    } catch (error) {
      this.deps.log('apns key unusable', { error: error instanceof Error ? error.message : String(error) })
      return null
    }
  }

  private session(env: ApnsEnv): ClientHttp2Session {
    const held = this.sessions.get(env)
    if (held !== undefined && !held.closed && !held.destroyed) return held
    const session = connect(HOSTS[env])
    const drop = (): void => {
      if (this.sessions.get(env) === session) this.sessions.delete(env)
    }
    session.on('error', drop)
    session.on('close', drop)
    session.on('goaway', drop)
    session.setTimeout(10 * 60_000, () => session.close())
    this.sessions.set(env, session)
    return session
  }

  private rawPost(env: ApnsEnv, token: string, headers: Record<string, string>, body: string): Promise<{ status: number; apnsId: string; reason: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('APNs did not answer in 15 s')), 15_000)
      try {
        const req = this.session(env).request({ ':method': 'POST', ':path': `/3/device/${token}`, ...headers })
        let status = 0
        let apnsId = ''
        let text = ''
        req.setEncoding('utf8')
        req.on('response', (h) => {
          status = Number(h[':status'] ?? 0)
          apnsId = String(h['apns-id'] ?? '')
        })
        req.on('data', (chunk: string) => {
          text += chunk
        })
        req.on('end', () => {
          clearTimeout(timer)
          let reason = ''
          try {
            reason = String((JSON.parse(text) as { reason?: unknown }).reason ?? '')
          } catch {
            reason = ''
          }
          resolve({ status, apnsId, reason })
        })
        req.on('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        req.end(body)
      } catch (error) {
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  /** One push to one registration. Tries the other environment once on BadDeviceToken (a token of the other kind). */
  private async deliver(deviceId: string, item: PushItem, silentOk = false): Promise<ApnsResult | null> {
    const reg = this.regs[deviceId]
    const jwt = this.jwt()
    if (reg === undefined || jwt === null) return null
    const { body, collapseId } = payloadOf(item, reg.key ? Buffer.from(reg.key, 'base64') : null)
    const post = this.deps.post ?? ((env, token, headers, text) => this.rawPost(env, token, headers, text))
    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      'apns-topic': reg.bundle,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': collapseId,
      'apns-expiration': String(Math.floor(this.now() / 1000) + 6 * 3600),
      'content-type': 'application/json',
    }
    let env = reg.env
    let answer = await post(env, reg.token, headers, body)
    if (answer.status === 400 && answer.reason === 'BadDeviceToken') {
      const other: ApnsEnv = env === 'sandbox' ? 'production' : 'sandbox'
      const again = await post(other, reg.token, headers, body)
      if (again.status === 200) {
        env = other
        reg.env = other
        this.save()
      }
      answer = again.status === 200 ? again : answer
    }
    if (answer.status === 410 || (answer.status === 400 && answer.reason === 'BadDeviceToken' && !silentOk)) {
      this.deps.log('apns token refused', { device: deviceId, status: answer.status, reason: answer.reason })
    }
    if (answer.status === 410) this.unregister(deviceId)
    const result: ApnsResult = { ...answer, env }
    this.last = result
    this.deps.log('apns sent', { device: deviceId, kind: item.kind, status: answer.status, apnsId: answer.apnsId, reason: answer.reason, env, enc: body.includes('"enc":') })
    return result
  }

  /** Push one item to every registered iPhone. Never throws. */
  async push(item: PushItem): Promise<ApnsResult[]> {
    if (this.sent.has(item.kind + item.rowId)) return []
    this.sent.add(item.kind + item.rowId)
    if (this.sent.size > DEDUPE) this.sent.delete(this.sent.values().next().value as string)
    const out: ApnsResult[] = []
    for (const deviceId of this.registered()) {
      if (!this.deps.paired(deviceId)) continue
      try {
        const result = await this.deliver(deviceId, item)
        if (result !== null) out.push(result)
      } catch (error) {
        this.deps.log('apns failed', { device: deviceId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return out
  }

  async test(deviceId: string): Promise<ApnsResult | null> {
    const id = `test-${this.now()}`
    return this.deliver(deviceId, { kind: 'reply', rowId: id, preview: 'Test push. If you can read this, the lock-screen preview works.' })
  }

  private consider(change: DataChange): void {
    // The answer to a message he sent on to another chat (reply-wake.ts): the main agent is not told, so he is.
    if (change.entity === 'turn_lease' && Object.keys(this.regs).length > 0) {
      void copyWakeOf(change, this.deps.store, this.now())
        .then((wake) => (wake === null || this.now() - wake.at > 10 * 60_000 ? undefined : this.push({ kind: 'reply', rowId: wake.id, preview: wake.text, chat: wake.chat })))
        .catch(() => undefined)
      return
    }
    if (change.entity !== 'chat_item' || change.row === undefined || Object.keys(this.regs).length === 0) return
    const row = change.row as unknown as RowLike
    const found = pushOf(row, this.now())
    if (found === null) return
    const item: PushItem = { ...found, preview: cardSummaryOf(row) }
    // A row replayed by a restart or a late sync is not news: only what was written in the last ten minutes pushes.
    if (typeof row.createdAt === 'number' && this.now() - row.createdAt > 10 * 60_000) return
    if (item.kind === 'reply') {
      void this.push(item)
      return
    }
    // Most cards are answered by the agent for him within seconds: only one still open after a pause reaches his lock screen.
    const timer = setTimeout(() => {
      void this.deps.store
        .get('chat_item', item.rowId)
        .then((fresh) => {
          if (fresh !== null && pushOf(fresh, this.now()) !== null) return this.push({ ...item, preview: cardSummaryOf(fresh) || item.preview })
          return undefined
        })
        .catch(() => undefined)
    }, CARD_PAUSE_MS)
    timer.unref?.()
  }

  start(): () => void {
    this.deps.host.addRpc(PUSH_REGISTER, async (deviceId, args) => this.register(deviceId, args))
    this.deps.host.addRpc(PUSH_UNREGISTER, async (deviceId) => ({ ok: this.unregister(deviceId) }))
    this.deps.host.addRpc(PUSH_STATUS, async () => this.status())
    this.deps.host.addRpc(PUSH_TEST, async (deviceId) => {
      const result = await this.test(deviceId)
      return result === null ? { ok: false, reason: 'not registered or no key' } : { ok: result.status === 200, ...result }
    })
    const off = this.deps.store.onChange((change) => {
      if (change.batch !== undefined) for (const each of change.batch) this.consider(each)
      else this.consider(change)
    })
    return () => {
      off()
      for (const session of this.sessions.values()) session.close()
      this.sessions.clear()
    }
  }
}
