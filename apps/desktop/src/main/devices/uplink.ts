/**
 * When another brain answers (it is first in the brain order), this node connects OUT to that brain's /v1/rpc as
 * a device: hello with its facts and tools, then it runs the tool commands the brain sends and answers with
 * device.result (protocol s11). So a computer behind a firewall still lends its browser, files and approvals.
 * The brain's certificate is pinned from its device row; the pass is this node's own (its hash is in the mesh's
 * pass table, which travels to the brains in the bundle).
 */
import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:https'
import type { TLSSocket } from 'node:tls'

import { proxyAgent } from './socks'

import { WsConnection } from './ws'
import type { DeviceFacts, DeviceToolResult } from './types'

const RECHECK_MS = 15_000
const HEALTH_TIMEOUT_MS = 3000
/**
 * A link that has heard nothing for this long is dead even if its socket says open. This node pings on every check
 * (and the brain pings every 25 s), so a live link always hears something well inside it. Without it a link whose path
 * died quietly (the PC slept, the VPN dropped) stayed "connected" here while the brain had long seen it go, and the
 * PC never dialled again until the operating system gave up on the socket.
 */
export const UPLINK_SILENT_MS = 70_000
/** A link that ended after working this long is dialled again at once, not at the next check 15 s later. */
const QUICK_REDIAL_AFTER_MS = 10_000
const QUICK_REDIAL_MS = 1_000

export interface UplinkTarget {
  id: string
  urls: string[]
  fp: string
}

export interface UplinkDeps {
  /** The brain to serve, or null when this node is the one answering (or Devices is off). */
  target: () => UplinkTarget | null
  pass: () => string
  facts: () => DeviceFacts
  /** Runs a device command of kind "tool". */
  runTool: (command: unknown) => Promise<DeviceToolResult>
  /** Any other device command (open_url, notify...): done here, answered with device.ack. */
  other?: (command: Record<string, unknown>) => Promise<{ ok: boolean; note: string }>
  log?: (message: string, detail?: Record<string, unknown>) => void
  onState?: (connectedTo: string | null) => void
  /** Tests pass their own dial and clock. */
  connect?: typeof connectPinned
  now?: () => number
}

/** Opens a WebSocket to `url` with the certificate pinned to `fp`. Rejects on a wrong certificate or a refusal. */
export function connectPinned(url: string, fp: string, pass: string, timeoutMs = 8000): Promise<WsConnection> {
  return new Promise((ok, fail) => {
    // The socket timeout below only starts once a socket exists; a dial through the proxy that never hands one over
    // would leave this waiting for ever, and the uplink (busy while it dials) would never try again. One hard deadline.
    const deadline = setTimeout(() => req.destroy(new Error('No answer.')), timeoutMs + 20_000)
    deadline.unref?.()
    const resolve = (conn: WsConnection): void => {
      clearTimeout(deadline)
      ok(conn)
    }
    const reject = (error: Error): void => {
      clearTimeout(deadline)
      fail(error)
    }
    const req = request(`${url}/v1/rpc`, {
      // Through the devices proxy when one is set, or the built-in overlay for its hosts (devices/socks.ts proxyFor).
      agent: proxyAgent(new URL(url).hostname),
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        Authorization: `Bearer ${pass}`,
      },
    })
    req.on('socket', (socket) => {
      socket.once('secureConnect', () => {
        const raw = (socket as TLSSocket).getPeerCertificate().raw
        if (raw === undefined || createHash('sha256').update(raw).digest('base64url') !== fp) req.destroy(new Error('The other device showed a different certificate.'))
      })
    })
    req.on('timeout', () => req.destroy(new Error('No answer.')))
    req.on('response', (res) => {
      res.resume()
      reject(new Error(res.statusCode === 401 ? 'The other device does not know this one yet.' : `Refused (${res.statusCode ?? 0}).`))
    })
    req.on('error', reject)
    req.on('upgrade', (_res, socket, head) => {
      socket.setTimeout(0)
      const conn = new WsConnection(socket, true)
      if (head.length > 0) conn.feed(head)
      resolve(conn)
    })
    req.end()
  })
}

export class AuthorityUnreachableError extends Error {
  constructor(message = 'Send held: authority unreachable') {
    super(message)
    this.name = 'AuthorityUnreachableError'
  }
}

export class Uplink {
  private conn: WsConnection | null = null
  private connectedTo: string | null = null
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private next = 1
  private running = false
  /** A quick dial after a link that worked has ended (not waiting for the next 15 s check). */
  private redial: NodeJS.Timeout | null = null
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()

  constructor(private readonly deps: UplinkDeps) {}

  start(): void {
    if (this.running) return
    this.running = true
    void this.tick()
    this.timer = setInterval(() => void this.tick(), RECHECK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    this.running = false
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.redial !== null) clearTimeout(this.redial)
    this.redial = null
    this.drop()
  }

  /** The brain this node is serving now, or null. */
  get target(): string | null {
    return this.connectedTo
  }

  /** Says hello again (the tools or facts changed). */
  refresh(): void {
    this.hello()
  }

  /** Checks the target now: connects, moves to another brain, or lets go. */
  async tick(): Promise<void> {
    if (!this.running || this.busy) return
    const target = this.deps.target()
    if (target === null) {
      this.drop()
      return
    }
    if (this.conn?.isOpen === true && this.connectedTo === target.id) {
      const silent = this.now() - this.conn.lastHeardAt
      if (silent < UPLINK_SILENT_MS) {
        // Traffic both ways on every check: the brain answers a ping with a pong even when it has nothing to say, and a
        // write on a dead path fails, so a link that died quietly shows here within a check or two.
        this.conn.ping()
        return
      }
      this.deps.log?.('Link to the answering device went silent, dialling again', { device: target.id, silentMs: silent })
    }
    this.drop()
    this.busy = true
    try {
      for (const url of target.urls) {
        try {
          const conn = await (this.deps.connect ?? connectPinned)(url, target.fp, this.deps.pass(), HEALTH_TIMEOUT_MS * 2)
          // Stopped, or another tick won, while this one dialled: do not keep a second link.
          if (!this.running) {
            conn.close(1000, 'stopped')
            return
          }
          this.attach(conn, target.id)
          this.deps.log?.('Serving tools to the answering device', { device: target.id })
          return
        } catch {
          // Try its next address.
        }
      }
    } finally {
      this.busy = false
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private attach(conn: WsConnection, id: string): void {
    this.conn = conn
    this.connectedTo = id
    const openedAt = this.now()
    conn.onClose((code) => {
      if (this.conn !== conn) return
      this.drop()
      // The brain went (restarted, the path blinked): dial again now, not up to 15 s later; meanwhile tool calls
      // and authority checks would fail. Only after a link that worked for a while, so a brain that refuses this
      // node at once (taken out, 4003) is not dialled every second.
      if (!this.running || this.now() - openedAt < QUICK_REDIAL_AFTER_MS || this.redial !== null) return
      this.deps.log?.('Link to the answering device ended, dialling again', { device: id, code })
      this.redial = setTimeout(() => {
        this.redial = null
        void this.tick()
      }, QUICK_REDIAL_MS)
      this.redial.unref?.()
    })
    conn.onMessage((message) => {
      if ('text' in message) void this.onText(message.text)
    })
    this.hello()
    this.deps.onState?.(id)
  }

  private hello(): void {
    if (this.conn?.isOpen !== true) return
    const facts = this.deps.facts()
    this.conn.sendText(JSON.stringify({ type: 'hello', device: facts, tools: facts.tools ?? [] }))
  }

  private call(method: string, args: unknown[]): void {
    if (this.conn?.isOpen !== true) return
    this.conn.sendText(JSON.stringify({ type: 'call', id: `u${this.next++}`, method, args }))
  }

  /** Request a response over the authenticated, pinned node link. */
  rpcCall(method: string, params: unknown[], timeoutMs = 8000): Promise<unknown> {
    const conn = this.conn
    if (conn?.isOpen !== true) return Promise.reject(new AuthorityUnreachableError())
    const id = `u${this.next++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AuthorityUnreachableError())
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        conn.sendText(JSON.stringify({ type: 'call', id, method, args: params }))
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new AuthorityUnreachableError())
      }
    })
  }

  private async onText(text: string): Promise<void> {
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    if (frame['type'] === 'result' && typeof frame['id'] === 'string') {
      const waiting = this.pending.get(frame['id'])
      if (waiting === undefined) return
      this.pending.delete(frame['id'])
      clearTimeout(waiting.timer)
      if (frame['ok'] === true) waiting.resolve(frame['value'])
      else waiting.reject(new Error(typeof frame['error'] === 'string' ? frame['error'] : 'RPC refused'))
      return
    }
    if (frame['type'] !== 'event' || frame['name'] !== 'device.command') return
    const command = frame['payload']
    if (typeof command !== 'object' || command === null) return
    const value = command as Record<string, unknown>
    const id = typeof value['id'] === 'string' ? value['id'] : ''
    if (id === '') return
    if (value['kind'] === 'tool') {
      const result = await this.deps.runTool(command)
      this.call('device.result', result.ok ? [id, true, result.value] : [id, false, result.error])
      return
    }
    const done = this.deps.other === undefined ? { ok: false, note: 'This device does not do that.' } : await this.deps.other(value).catch(() => ({ ok: false, note: 'It failed here.' }))
    this.call('device.ack', [id, done.ok, done.note])
  }

  private drop(): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new AuthorityUnreachableError())
    }
    this.pending.clear()
    const conn = this.conn
    this.conn = null
    if (this.connectedTo !== null) this.deps.onState?.(null)
    this.connectedTo = null
    conn?.close(1000, 'moving on')
  }
}
