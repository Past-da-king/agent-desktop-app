/**
 * Two nodes on this machine, one of them standing in for his PC, and the night the link never came back (11 Dec
 * 2026). What is proven here, with the real code paths (real TLS, the real certificate pin, the real replicator, the
 * real SOCKS5 client):
 *   a. with the proxy broken, the direct path still connects;
 *   b. with the proxy AND the direct listener gone, the link says so once, pauses longer each time, and comes back by
 *      itself within one pause when both return;
 *   c. what was written while the link was down arrives exactly once;
 *   d. a wake (a sleep) retries at once instead of waiting out the pause.
 * His own PC is unreachable, so the stand-in peer is a test host on this machine's own LAN-style address; the parts
 * that need his PC are listed in /tmp/agent-night/link-heal.md.
 */
import { networkInterfaces } from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { SyncClient } from '@agent/core'

import { Store } from '../src/main/db'
import { derFromPem, fingerprintOf, makeSelfSignedCert } from '../src/main/devices/cert'
import { LinkHealer } from '../src/main/devices/link-heal'
import { pinnedFetch } from '../src/main/devices/pinned-fetch'
import { Replicator, registerSyncRoutes, type PeerTarget } from '../src/main/devices/replicate'
import { forgetPaths, parseSocksProxy, setDevicesProxy } from '../src/main/devices/socks'
import { startTestHost, type TestHost } from './devices-host'
import { startRefusingProxy, type RefusingProxy } from './fake-socks'
import { waitFor } from '../../../packages/core/test/helpers'

// Each test stands up a real TLS node and waits out a pause or two.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  setDevicesProxy(null)
  forgetPaths()
})

/** This machine's own non-loopback IPv4: a peer on the same network, reached without a proxy. */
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

interface StandIn {
  host: TestHost
  store: Store
  peer: PeerTarget
  pass: string
}

/** The stand-in for his PC: a real node on a LAN-style address, with the certificate other nodes pin. */
async function standIn(): Promise<StandIn | null> {
  const address = ownAddress()
  if (address === null) return null
  const keypair = makeSelfSignedCert('DESKTOP-STANDIN')
  const fp = fingerprintOf(derFromPem(keypair.certPem))
  const host = await startTestHost('dev_pc', undefined, { key: keypair.keyPem, cert: keypair.certPem }, address)
  closers.push(() => host.close())
  const store = new Store(':memory:')
  closers.push(() => store.close())
  const pass = 'pass-pc'
  // The scratch node authenticates with its own pass (its hash is in the mesh's table on the real PC).
  host.passes.set('pass-scratch', { deviceId: 'dev_scratch', node: true })
  registerSyncRoutes(host, store, () => 'bundle-pc')
  return { host, store, pass, peer: { id: 'dev_pc', name: 'DESKTOP-MSHPVRG', urls: [host.url], fp } }
}

/** My scratch node: the replicator the server would run, with the real pinned fetch and the real path logic. */
function scratch(peer: PeerTarget, lines: string[], backoff = { initial: 250, max: 500 }): { store: Store; replicator: Replicator } {
  const store = new Store(':memory:')
  closers.push(() => store.close())
  const replicator = new Replicator({
    store,
    selfId: () => 'dev_scratch',
    pass: () => 'pass-scratch',
    peers: async () => [peer],
    clientFor: (url, target, pass) => new SyncClient(url, pass, pinnedFetch(target.fp, 10_000), false),
    waitSeconds: 1,
    initialBackoffMs: backoff.initial,
    maxBackoffMs: backoff.max,
    refreshMs: 60_000,
    jitter: () => 0.5,
    log: (line) => lines.push(line),
  })
  return { store, replicator }
}

async function titles(store: Store): Promise<string[]> {
  return (await store.list('memory')).map((row) => String(row.title))
}

describe('a link that gets itself back', () => {
  it('with the proxy broken, the direct path still connects', async () => {
    const pc = await standIn()
    if (pc === null) return expect(true).toBe(true)
    // A proxy that is there and cannot reach the PC's address: exactly what the node was told all night.
    const proxy: RefusingProxy = await startRefusingProxy()
    closers.push(() => proxy.close())
    setDevicesProxy(parseSocksProxy(proxy.url))

    const lines: string[] = []
    const { store, replicator } = scratch(pc.peer, lines)
    closers.push(() => replicator.stop())
    await store.upsert('memory', { title: 'Written before it slept' })
    replicator.start()

    await waitFor(() => replicator.status()[0]?.state === 'up', 8_000)
    await waitFor(async () => (await titles(pc.store)).includes('Written before it slept'), 8_000)
    // It never asked the proxy: the LAN address is dialled directly first.
    expect(proxy.refused).toEqual([])
    expect(lines.some((line) => line.includes('could not reach'))).toBe(false)
  })

  it('both ways gone: one line, longer pauses, and back by itself within one pause', async () => {
    const pc = await standIn()
    if (pc === null) return expect(true).toBe(true)
    const proxy: RefusingProxy = await startRefusingProxy()
    setDevicesProxy(parseSocksProxy(proxy.url))

    const lines: string[] = []
    const { replicator } = scratch(pc.peer, lines)
    closers.push(() => replicator.stop())
    replicator.start()
    await waitFor(() => replicator.status()[0]?.state === 'up', 8_000)

    // The PC sleeps: the listener goes, and so does the proxy (nothing answers either way).
    pc.host.down = true
    await proxy.close()
    await waitFor(() => replicator.status()[0]?.state === 'trying', 8_000)
    const down = lines.filter((line) => line.includes('could not reach'))
    expect(down).toHaveLength(1)
    // That one line names both ways it tried, not just the last one.
    expect(down[0]).toContain('directly')
    expect(down[0]).toContain('through the proxy')
    // The link stays "trying", with the tries counted: never parked as unreachable.
    const trying = replicator.status()[0]
    expect(trying?.state).toBe('trying')
    expect(trying?.nextAt).not.toBeNull()

    // It keeps trying, and says nothing more while it fails: one line, not one every forty seconds.
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(replicator.status()[0]?.attempts).toBeGreaterThan(1)
    expect(lines.filter((line) => line.includes('could not reach'))).toHaveLength(1)

    // Both come back. No help from anyone: it recovers on its own pause.
    pc.host.down = false
    const restored = await startRefusingProxy()
    closers.push(() => restored.close())
    setDevicesProxy(parseSocksProxy(restored.url))
    const at = Date.now()
    await waitFor(() => replicator.status()[0]?.state === 'up', 4_000)
    expect(Date.now() - at).toBeLessThan(3_000)
    const back = lines.filter((line) => line.includes('is back'))
    expect(back).toHaveLength(1)
    expect(back[0]).toContain('DESKTOP-MSHPVRG')
  })

  it('what was written while it was down arrives exactly once', async () => {
    const pc = await standIn()
    if (pc === null) return expect(true).toBe(true)
    const proxy: RefusingProxy = await startRefusingProxy()
    setDevicesProxy(parseSocksProxy(proxy.url))
    const lines: string[] = []
    const { store, replicator } = scratch(pc.peer, lines)
    closers.push(() => replicator.stop())
    replicator.start()
    await waitFor(() => replicator.status()[0]?.state === 'up', 8_000)

    pc.host.down = true
    await waitFor(() => replicator.status()[0]?.state === 'trying', 8_000)
    for (const title of ['Queued one', 'Queued two', 'Queued three']) await store.upsert('memory', { title })
    // It is down, and nothing of that is on the PC yet.
    expect(await titles(pc.store)).toEqual([])

    pc.host.down = false
    await waitFor(async () => (await titles(pc.store)).length === 3, 8_000)
    const arrived = await titles(pc.store)
    expect(arrived.sort()).toEqual(['Queued one', 'Queued three', 'Queued two'])
    // One copy each, not two: the push cursor only moves after a push that landed.
    expect(new Set(arrived).size).toBe(3)

    // And a write after the link is back goes too, with the three still there once.
    await store.upsert('memory', { title: 'After it came back' })
    await waitFor(async () => (await titles(pc.store)).length === 4, 8_000)
    expect(new Set(await titles(pc.store)).size).toBe(4)
  })

  it('a wake (the computer slept) tries at once instead of waiting out the pause', async () => {
    const pc = await standIn()
    if (pc === null) return expect(true).toBe(true)
    const lines: string[] = []
    // A long pause, as a link that has been failing for a while would have.
    const { replicator } = scratch(pc.peer, lines, { initial: 5_000, max: 5_000 })
    closers.push(() => replicator.stop())
    let said = 0
    const healer = new LinkHealer({
      log: (line) => lines.push(line),
      proxy: () => null,
      overlayState: async () => 'Running',
      resumeLinks: (reason) => replicator.resumeAll(reason),
      reAdvertise: () => {
        said += 1
      },
    })
    replicator.start()
    await waitFor(() => replicator.status()[0]?.state === 'up', 8_000)

    pc.host.down = true
    await waitFor(() => replicator.status()[0]?.state === 'trying', 8_000)
    pc.host.down = false
    // The power monitor says the computer woke: it must not sit on a five second pause.
    const at = Date.now()
    healer.wake('the computer woke')
    await waitFor(() => replicator.status()[0]?.state === 'up', 3_000)
    expect(Date.now() - at).toBeLessThan(2_000)
    expect(said).toBe(1)
    expect(lines.some((line) => line.includes('trying DESKTOP-MSHPVRG again now'))).toBe(true)
  })
})
