/**
 * A change that does not land is asked for again, never passed over (11 Dec 2026).
 *
 * The bug he hit: a voice note from his phone was on the node (row, change_log entry and payload all correct) and never
 * appeared on his PC. The hop is claim by claim: the node hands over a page, the PC applies it, and the PC's cursor
 * moves on. Every place that could drop a row in silence, and what is proven about it here:
 *
 *  - a change the receiving store cannot read (no usable stamp, an empty husk payload): named back and applied to
 *    nothing, so it is asked for again instead of being stored as an empty message and skipped;
 *  - a log entry the sending node cannot read out of its own database (its row is gone): named back, and the page
 *    stops in front of it instead of being reported as delivered;
 *  - an answer cut by the link mid-page: read again, and every row in it lands;
 *  - a real voice row (8 KB of dictation plus its meta) crosses cut pages whole;
 *  - a page that stays unreadable is named loudly after a few passes and the link moves on, so one bad row can never
 *    stall every message behind it.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { SyncClient, type Change } from '@agent/core'

import { Store } from '../src/main/db'
import { Replicator, SETTLE_TRIES, peersFromRows, pullFrom, registerSyncRoutes } from '../src/main/devices/replicate'
import { startTestHost, type TestHost } from './devices-host'
import { waitFor } from '../../../packages/core/test/helpers'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean()
})

interface Node {
  id: string
  store: Store
  host: TestHost
  pass: string
  url: string
}

async function node(id: string): Promise<Node> {
  const store = new Store(':memory:')
  const host = await startTestHost(id)
  registerSyncRoutes(host, store, () => 'bundle-' + id)
  cleanups.push(async () => {
    await host.close()
    store.close()
  })
  return { id, store, host, pass: 'pass-' + id, url: host.url }
}

function wire(a: Node, b: Node): void {
  a.host.passes.set(b.pass, { deviceId: b.id, node: true })
  b.host.passes.set(a.pass, { deviceId: a.id, node: true })
}

/** A fetch that cuts the answer's body part-way through, the way a link that drops mid-page does. */
function cutFetch(cuts: { left: number }): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input as string, init).then(async (res) => {
      const text = await res.text()
      if (cuts.left <= 0 || !res.ok || text.length < 20) return new Response(text, { status: res.status, headers: res.headers })
      cuts.left -= 1
      return new Response(text.slice(0, Math.floor(text.length / 2)), { status: res.status, headers: res.headers })
    })) as typeof fetch
}

function row(id: string, text: string): Record<string, unknown> {
  return { kind: 'user', text, meta: '{}', createdAt: Date.now() }
}

async function linkAtoB(a: Node, b: Node, clientFor: (url: string, pass: string) => SyncClient, log?: (line: string) => void): Promise<Replicator> {
  const replicator = new Replicator({
    store: b.store,
    selfId: () => b.id,
    pass: () => b.pass,
    peers: () => peersFromRows(b.store, b.id),
    clientFor: (url, _peer, pass) => clientFor(url, pass),
    waitSeconds: 0,
    initialBackoffMs: 30,
    maxBackoffMs: 80,
    refreshMs: 60_000,
    ...(log === undefined ? {} : { log }),
  })
  cleanups.push(() => replicator.stop())
  await b.store.upsert('device', { id: a.id, name: a.id, kind: 'desktop', platform: 'linux', roles: ['brain'], priority: 0, urls: [a.url], fp: '', facts: {}, pairedAt: 1, lastSeen: 1, revoked: false })
  replicator.start()
  return replicator
}

describe('a page is delivered or asked for again, never skipped', () => {
  it('a change the receiver cannot read is refused, not stored as an empty row, and named back to the sender', async () => {
    const a = await node('dev_a')
    const b = await node('dev_b')
    wire(a, b)
    // The husk a peer sends when it could not read a row: a change with no fields at all.
    const husk: Change = { entity: 'chat_item', id: 'husk', deleted: false, stamp: '1-0-dev_a', payload: {} }
    const done = await b.store.applyRemote([husk])
    expect(done.refused.map((entry) => entry.id)).toEqual(['husk'])
    expect(await b.store.get('chat_item', 'husk')).toBeNull()

    // Over the wire: the sender hears which rows did not land, so its push cursor cannot move past them.
    const page = a.store.changesAfter(0, 500)
    await a.store.upsert('chat_item', { id: 'real', ...row('real', 'a real message') })
    const answer = await fetch(a.url + '/v1/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + b.pass },
      body: JSON.stringify({ device: b.id, changes: [...page.changes.map((change) => ({ ...change })), husk] }),
    })
    const body = (await answer.json()) as { refused?: Array<{ id: string; reason: string }> }
    expect(body.refused?.map((entry) => entry.id)).toEqual(['husk'])
    expect(body.refused?.[0]?.reason).toContain('empty')
  })

  it('a log entry whose row is gone stops the page and is named back, it is not reported as delivered', async () => {
    const a = await node('dev_a')
    await a.store.upsert('chat_item', { id: 'one', ...row('one', 'first') })
    await a.store.upsert('chat_item', { id: 'two', ...row('two', 'second') })
    // The log still points at a row the table no longer holds (a purge, a damaged database): today the peer is told
    // the page is delivered and that row is gone from it for good.
    a.store['db'].prepare("DELETE FROM rows WHERE entity = 'chat_item' AND cid = 'two'").run()
    const page = await pullFrom(a.store, 0, 0, 'peer')
    expect(page.unreadable.map((entry) => entry.id)).toEqual(['two'])
    expect(page.unreadable[0]?.reason).toBe('row gone')
    const ghost = page.unreadable[0]?.seq ?? 0
    // The cursor stops in front of the hole, and what came before it is still in the page.
    expect(page.cursor).toBeLessThan(ghost)
    expect(page.changes.map((change) => change.id)).toEqual(['one'])
  })

  it('an answer cut by the link mid-page is read again and every row in it lands', async () => {
    const a = await node('dev_a')
    const b = await node('dev_b')
    wire(a, b)
    for (let i = 0; i < 20; i += 1) await a.store.upsert('chat_item', { id: 'row-' + i, ...row('row-' + i, 'message ' + i) })
    const cuts = { left: 4 }
    await linkAtoB(a, b, (url, pass) => new SyncClient(url, pass, cutFetch(cuts), true))
    await waitFor(async () => (await b.store.list('chat_item')).length >= 20, 20_000)
    expect((await b.store.list('chat_item')).length).toBe(20)
  }, 30_000)

  it('a real voice row (8 KB of dictation and its meta) crosses cut pages whole', async () => {
    const a = await node('dev_a')
    const b = await node('dev_b')
    wire(a, b)
    const said = 'And another thing about the app. '.repeat(230)
    const meta = {
      attachments: [],
      origin: { deviceId: 'dev_phone', kind: 'phone' },
      dictation: { id: '20261211-014211', pending: false, failed: true },
      voice: { file: 'take-20261211-014211.wav' },
      delivered: true,
    }
    await a.store.upsert('chat_item', { id: 'send-voice-1', kind: 'user', text: said, createdAt: Date.now(), meta: JSON.stringify(meta) })
    const cuts = { left: 3 }
    await linkAtoB(a, b, (url, pass) => new SyncClient(url, pass, cutFetch(cuts), true))
    await waitFor(async () => (await b.store.get('chat_item', 'send-voice-1')) !== null, 20_000)
    const landed = await b.store.get('chat_item', 'send-voice-1')
    expect(landed?.text).toBe(said)
    expect(JSON.parse(landed?.meta ?? '{}')).toEqual(meta)
  }, 30_000)

  it('a page that stays unreadable is named loudly after a few passes and the link moves on', async () => {
    const a = await node('dev_a')
    const b = await node('dev_b')
    wire(a, b)
    const lines: string[] = []
    let pulls = 0
    const withRubbish: typeof fetch = ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input as string, init).then(async (res) => {
        const text = await res.text()
        if (!String(input).includes('/v1/sync/pull')) return new Response(text, { status: res.status, headers: res.headers })
        pulls += 1
        const body = JSON.parse(text) as Record<string, unknown>
        // One item in every answer that is not a change at all: the page can never be fully read.
        body.changes = [...((body.changes as unknown[]) ?? []), { nonsense: true }]
        return new Response(JSON.stringify(body), { status: 200, headers: res.headers })
      })) as typeof fetch
    await linkAtoB(a, b, (url, pass) => new SyncClient(url, pass, withRubbish, true), (line) => lines.push(line))
    await a.store.upsert('chat_item', { id: 'later', ...row('later', 'a message behind the bad page') })
    await waitFor(async () => (await b.store.list('chat_item')).some((item) => item.id === 'later'), 20_000)
    // Valid rows land on the first pull. The invalid item settles on a later pass.
    await waitFor(() => lines.some(line => line.includes('could not take page:') && line.includes('not changes')), 8000)
    expect(pulls).toBeGreaterThan(SETTLE_TRIES)
  }, 30_000)
})
