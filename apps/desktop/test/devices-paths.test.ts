/**
 * Every way to a peer, not one pinned proxy (11 Dec 2026). The node that lost his PC all night was pointed at a
 * SOCKS5 proxy and used it for every address it held, so a proxy that could not reach the PC's LAN address took the
 * whole device with it, and the app waited for an operator.
 */
import { networkInterfaces } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { derFromPem, fingerprintOf, makeSelfSignedCert } from '../src/main/devices/cert'
import { pinnedFetch } from '../src/main/devices/pinned-fetch'
import { registerSyncRoutes } from '../src/main/devices/replicate'
import { forgetPaths, notePathResult, parseSocksProxy, pathsFor, setDevicesProxy } from '../src/main/devices/socks'
import { startTestHost } from './devices-host'
import { startRefusingProxy, type RefusingProxy } from './fake-socks'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  setDevicesProxy(null)
  forgetPaths()
})

/** The interfaces of a computer with a LAN address and no overlay route (tests never lean on this machine's own). */
const LAN_ONLY = { eth0: [{ address: '192.168.1.36', netmask: '255.255.255.0', family: 'IPv4', internal: false, mac: '00:00:00:00:00:00' }] } as unknown as ReturnType<typeof networkInterfaces>

describe('which way a peer is dialled', () => {
  it('a LAN address is dialled directly first when a proxy is set, and through it second', () => {
    setDevicesProxy(parseSocksProxy('socks5://127.0.0.1:1055'))
    const paths = pathsFor('192.168.1.36', LAN_ONLY)
    expect(paths.map((path) => path.kind)).toEqual(['direct', 'proxy'])
    expect(paths[1]?.proxy).toEqual({ host: '127.0.0.1', port: 1055 })
  })

  it('an overlay address goes through the proxy first, because the OS cannot route it itself', () => {
    setDevicesProxy(parseSocksProxy('socks5://127.0.0.1:1055'))
    expect(pathsFor('100.84.55.108', LAN_ONLY).map((path) => path.kind)).toEqual(['proxy', 'direct'])
  })

  it('both ways stay in the list even after one of them worked: a path is never pinned', () => {
    setDevicesProxy(parseSocksProxy('socks5://127.0.0.1:1055'))
    notePathResult('192.168.1.36', 'proxy', true)
    expect(pathsFor('192.168.1.36', LAN_ONLY).map((path) => path.kind)).toEqual(['proxy', 'direct'])
    notePathResult('192.168.1.36', 'proxy', false)
    expect(pathsFor('192.168.1.36', LAN_ONLY).map((path) => path.kind)).toEqual(['direct', 'proxy'])
  })

  it('this computer itself is always dialled directly, and a host with no proxy has one way', () => {
    setDevicesProxy(parseSocksProxy('socks5://127.0.0.1:1055'))
    expect(pathsFor('127.0.0.1', LAN_ONLY)).toEqual([{ kind: 'direct', proxy: null }])
    expect(pathsFor('localhost', LAN_ONLY)).toEqual([{ kind: 'direct', proxy: null }])
    setDevicesProxy(null)
    expect(pathsFor('192.168.1.36', LAN_ONLY).map((path) => path.kind)).toEqual(['direct'])
  })
})

describe('a request to a peer with the proxy broken', () => {
  it('reaches it directly, where before every byte went through the dead proxy', async () => {
    // A real node on a real non-loopback address of this machine: the direct path is the one that works.
    const address = ownAddress()
    if (address === null) {
      expect(true).toBe(true)
      return
    }
    const keypair = makeSelfSignedCert('stand-in-peer')
    const fp = fingerprintOf(derFromPem(keypair.certPem))
    const host = await startTestHost('dev_peer', undefined, { key: keypair.keyPem, cert: keypair.certPem }, address)
    closers.push(() => host.close())
    const store = new Store(':memory:')
    closers.push(() => store.close())
    await store.upsert('memory', { title: 'Reachable directly' })
    registerSyncRoutes(host, store, () => 'bundle')
    host.passes.set('pass-a', { deviceId: 'dev_a', node: true })

    // The proxy is there and refuses every CONNECT, as his PC's did ("code 1").
    const proxy: RefusingProxy = await startRefusingProxy()
    closers.push(() => proxy.close())
    setDevicesProxy(parseSocksProxy(proxy.url))

    const reply = await pinnedFetch(fp, 10_000)(`${host.url}/v1/sync/pull?since=0&wait=0`, { headers: { authorization: 'Bearer pass-a' } })
    expect(reply.status).toBe(200)
    const body = (await reply.json()) as { changes: Array<{ payload: { title?: string } }> }
    expect(body.changes.map((change) => change.payload.title)).toContain('Reachable directly')
    // The proxy was never asked: the direct path worked first, as the LAN address is meant to.
    expect(proxy.refused).toEqual([])

    // Now the proxy is tried first (the order a remembered overlay path gives). It refuses, and the request still
    // gets through, on the direct path: the fallback, proven rather than assumed.
    notePathResult(address, 'proxy', true)
    const again = await pinnedFetch(fp, 10_000)(`${host.url}/v1/sync/pull?since=0&wait=0`, { headers: { authorization: 'Bearer pass-a' } })
    expect(again.status).toBe(200)
    expect(proxy.refused).toEqual([`${address}:${new URL(host.url).port}`])
  })
})

/** This machine's own address that is not loopback: what a peer on the same LAN would have. */
function ownAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.internal) continue
      if (entry.family !== 'IPv4' && (entry.family as unknown) !== 4) continue
      if (entry.address.startsWith('169.254.')) continue
      return entry.address
    }
  }
  return null
}
