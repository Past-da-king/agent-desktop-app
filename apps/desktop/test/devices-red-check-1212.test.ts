/**
 * The red check for 11 Dec 2026, kept with the fix: written against the shipped code as it was (release/0.2.183) it
 * fails there (the proxy-only error below, and seven lines where one belongs), and passes on this branch. Two things the night needed and did not have:
 *   1. a peer on a LAN address is reached when the SOCKS5 proxy that is set cannot reach that address;
 *   2. a link that cannot be reached says so once, not once per attempt.
 */
import { createServer } from 'node:https'
import { networkInterfaces } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { SyncClient } from '@agent/core'

import { Store } from '../src/main/db'
import { derFromPem, fingerprintOf, makeSelfSignedCert } from '../src/main/devices/cert'
import { pinnedFetch } from '../src/main/devices/pinned-fetch'
import { Replicator } from '../src/main/devices/replicate'
import { parseSocksProxy, setDevicesProxy } from '../src/main/devices/socks'
import { createServer as createTcpServer, type Socket } from 'node:net'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  setDevicesProxy(null)
})

function ownAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue
      if (entry.address.startsWith('169.254.')) continue
      return entry.address
    }
  }
  return null
}

/** A SOCKS5 proxy that refuses every CONNECT with "general failure" (code 1), as the PC's proxy did. */
async function refusingProxy(): Promise<{ url: string; refused: string[]; close: () => Promise<void> }> {
  const refused: string[] = []
  const open = new Set<Socket>()
  const server = createTcpServer((client) => {
    open.add(client)
    client.on('error', () => undefined)
    client.once('data', () => {
      client.write(Buffer.from([0x05, 0x00]))
      client.once('data', (request: Buffer) => {
        const atyp = request[3]
        const name = atyp === 0x01 ? [...request.subarray(4, 8)].join('.') : request.subarray(5, 5 + (request[4] ?? 0)).toString()
        refused.push(`${name}:${request.readUInt16BE(atyp === 0x01 ? 8 : 5 + (request[4] ?? 0))}`)
        client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        client.end()
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `socks5://127.0.0.1:${port}`,
    refused,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of open) socket.destroy()
        server.close(() => done())
      }),
  }
}

describe('a peer on a LAN address with a proxy that cannot reach it', () => {
  it('is reached anyway (the proxy is one way, not the only way)', async () => {
    const address = ownAddress()
    if (address === null) return expect(true).toBe(true)
    const made = makeSelfSignedCert('stand-in')
    const fp = fingerprintOf(derFromPem(made.certPem))
    const server = createServer({ key: made.keyPem, cert: made.certPem }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, address, () => resolve()))
    closers.push(() => new Promise<void>((done) => server.close(() => done())))
    const port = (server.address() as { port: number }).port

    const proxy = await refusingProxy()
    closers.push(() => proxy.close())
    setDevicesProxy(parseSocksProxy(proxy.url))

    const reply = await pinnedFetch(fp, 5_000)(`https://${address}:${port}/`, {})
    expect(reply.status).toBe(200)
  }, 20_000)
})

describe('a link that cannot be reached', () => {
  it('says it once, not once per attempt', async () => {
    const lines: string[] = []
    const store = new Store(':memory:')
    closers.push(() => store.close())
    const replicator = new Replicator({
      store,
      selfId: () => 'dev_a',
      pass: () => 'pass-a',
      peers: async () => [{ id: 'gone', name: 'DESKTOP-MSHPVRG', urls: ['http://127.0.0.1:9'], fp: '' }],
      clientFor: (url, _peer, pass) => new SyncClient(url, pass, fetch, true),
      waitSeconds: 1,
      initialBackoffMs: 100,
      maxBackoffMs: 150,
      refreshMs: 60_000,
      log: (line) => lines.push(line),
    })
    closers.push(() => replicator.stop())
    replicator.start()
    await new Promise((resolve) => setTimeout(resolve, 900))
    // Several tries happened in that time; the person hears about it once.
    expect(lines.filter((line) => line.includes('could not reach')).length).toBe(1)
    expect(replicator.status()[0]?.state).toBe('trying')
  }, 20_000)
})
