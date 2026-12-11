/**
 * HTTPS to another node, pinned by certificate fingerprint (protocol s2). The TLS handshake finishes and the peer's
 * certificate is checked BEFORE a single byte of the request (a pairing code, a pass) is written. With no pin
 * (pairing by short code), the certificate is trusted on first use and its fingerprint is returned to be stored.
 */
// Plain http over the TLS socket that was already checked: the request can never open a second, unchecked connection.
import { request } from 'node:http'
import { connect, type TLSSocket } from 'node:tls'

import { fingerprintOf } from '../main/devices/cert'
import { notePathResult, pathsFor, setDevicesProxy, socksConnect, type DevicePath, type SocksProxy } from '../main/devices/socks'

/** Node-to-node connections go through this SOCKS5 proxy when set (agent-node config --proxy, or AGENT_NODE_PROXY). */
export function setNodeProxy(next: SocksProxy | null): void {
  setDevicesProxy(next)
}

export interface PinnedReply {
  status: number
  json: unknown
  /** The fingerprint the peer presented. */
  fp: string
}

export interface PinnedOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  /** Expected fingerprint; '' or undefined trusts on first use. */
  fp?: string
  pass?: string
  timeoutMs?: number
}

/**
 * A TLS connection to a node whose certificate has been checked: the peer's fingerprint must equal `fp` (or, with
 * fp '', anything: trust on first use). Nothing has been written to it yet. `peerFp` says what the peer showed.
 */
export async function pinnedSocket(target: URL, fp: string, timeoutMs = 15_000): Promise<TLSSocket & { peerFp: string }> {
  if (target.protocol !== 'https:') throw new Error('Nodes only talk over https.')
  // Every way to the node, in turn (main/devices/socks.ts pathsFor): a proxy that is down is not the node being away.
  const tried: string[] = []
  let last: Error | null = null
  for (const path of pathsFor(target.hostname)) {
    try {
      const socket = await pinnedSocketOnce(target, fp, timeoutMs, path)
      notePathResult(target.hostname, path.kind, true)
      return socket
    } catch (error) {
      if (error instanceof Error && (error.name === 'PinMismatch' || /different certificate/.test(error.message))) throw error
      last = error instanceof Error ? error : new Error(String(error))
      notePathResult(target.hostname, path.kind, false)
      tried.push(`${path.kind}: ${last.message}`)
    }
  }
  throw last === null ? new Error('No way to reach it.') : new Error(`No answer from ${target.host} (${tried.join('; ')}).`)
}

async function pinnedSocketOnce(target: URL, fp: string, timeoutMs: number, path: DevicePath): Promise<TLSSocket & { peerFp: string }> {
  const port = target.port === '' ? 443 : Number(target.port)
  const host = target.hostname.replace(/^\[|\]$/g, '')
  // Never through a proxy to this machine itself (the CLI's own health check).
  const tunnel = path.proxy === null ? null : await socksConnect(path.proxy, host, port, timeoutMs)
  const socket = await new Promise<TLSSocket>((resolve, reject) => {
    const isName = !/^[\d.]+$/.test(host) && !host.includes(':')
    const tls = connect({
      ...(tunnel === null ? { host, port } : { socket: tunnel }),
      rejectUnauthorized: false,
      ...(isName ? { servername: host } : {}),
    })
    const timer = setTimeout(() => {
      tls.destroy()
      reject(new Error(`No answer from ${target.host} in ${Math.round(timeoutMs / 1000)} s.`))
    }, timeoutMs)
    tls.once('secureConnect', () => {
      clearTimeout(timer)
      resolve(tls)
    })
    tls.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
  const peer = socket.getPeerCertificate(false)
  const seen = peer.raw === undefined ? '' : fingerprintOf(peer.raw)
  if (seen === '' || (fp !== '' && seen !== fp)) {
    socket.destroy()
    throw new Error('The other device showed a different certificate than the one in the pairing code. Nothing was sent.')
  }
  return Object.assign(socket, { peerFp: seen })
}

export async function pinnedJson(url: string, options: PinnedOptions = {}): Promise<PinnedReply> {
  const target = new URL(url)
  const host = target.hostname.replace(/^\[|\]$/g, '')
  const port = target.port === '' ? 443 : Number(target.port)
  const timeoutMs = options.timeoutMs ?? 15_000
  const socket = await pinnedSocket(target, options.fp ?? '', timeoutMs)
  const fp = socket.peerFp

  const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), 'utf8')
  return new Promise<PinnedReply>((resolve, reject) => {
    const req = request(
      {
        method: options.method ?? (payload === undefined ? 'GET' : 'POST'),
        host,
        port,
        path: `${target.pathname}${target.search}`,
        createConnection: () => socket,
        headers: {
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) }),
          ...(options.pass === undefined ? {} : { authorization: `Bearer ${options.pass}` }),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown = null
          try {
            json = text === '' ? null : (JSON.parse(text) as unknown)
          } catch {
            json = { error: text.slice(0, 300) }
          }
          resolve({ status: res.statusCode ?? 0, json, fp })
        })
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error(`No answer from ${target.host}.`)))
    req.on('error', reject)
    req.end(payload)
  })
}
