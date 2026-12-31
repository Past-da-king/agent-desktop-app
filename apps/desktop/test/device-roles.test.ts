/**
 * What each linked device may do (devices/sync-policy.ts, rpc-policy.ts), on real nodes: every node here is its own
 * DevicesService with replication on, its own empty data folder, database, certificate and port on loopback, reached
 * over pinned TLS with a pass from a real pairing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { encodeStamp, SyncClient, type Change, type EntityName, type Tool } from '@agent/core'

import { ENTITY_NAMES, Store } from '../src/main/db'
import { attachDevicesSync } from '../src/main/devices/attach'
import { DeviceToolHost } from '../src/main/devices/device-tool-host'
import { hashPass, newPass } from '../src/main/devices/passes'
import { pinnedFetch } from '../src/main/devices/pinned-fetch'
import { HandlerRegistry } from '../src/main/devices/registry'
import { DevicesService } from '../src/main/devices/service'
import { devicesState, type DevicesSync } from '../src/main/devices/sync'
import { ProfileStore } from '../src/main/apps/profiles'
import { SettingsStore } from '../src/main/settings'
import { connectRpc, pinnedRequest } from './devices-client'
import { testContext } from './support'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

interface TestNode {
  id: string
  store: Store
  service: DevicesService
  sync: DevicesSync
  base: string
  fp: string
  ran: string[]
  settings: SettingsStore
}

async function node(name: string): Promise<TestNode> {
  const dir = mkdtempSync(join(tmpdir(), `agent-roles-${name}-`))
  const store = new Store(join(dir, 'agent.db'))
  const data = new Map<string, string>()
  const secrets = { get: (n: string) => data.get(n) ?? null, set: (n: string, v: string) => void data.set(n, v), delete: (n: string) => void data.delete(n) }
  const settings = new SettingsStore(join(dir, 'settings.json'), { hostname: () => name })
  const ran: string[] = []
  const tool: Tool = { spec: { name: 'files_write', description: 'w', schema: { type: 'object', properties: {} } }, run: async (input) => { ran.push(String(input['path'])); return 'written' } }
  const service: DevicesService = new DevicesService({
    userData: dir, store, secrets, registry: new HandlerRegistry(), appVersion: '1.0.0', nodeName: () => name, platform: 'linux',
    ready: () => true, busy: () => false, rendererDir: join(dir, 'none'), emitWindow: () => undefined, kind: 'server',
    deviceTools: new DeviceToolHost({ tools: () => [tool], context: () => testContext(), shared: () => service.shareGroups(), inbox: join(dir, 'in'), ranDir: join(dir, 'ran') }),
  })
  await service.start()
  let status = service.status()
  for (let attempt = 0; attempt < 8 && !status.running; attempt += 1) {
    await service.configure({ listen: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 30000) })
    status = await service.setEnabled(true)
  }
  expect(status.running).toBe(true)
  const detach = attachDevicesSync(service, {
    store,
    bundle: { settings: { get: () => settings.get(), save: (p) => settings.save(p), onChange: (l) => settings.onChange(() => l()) }, secrets, profiles: new ProfileStore(join(dir, 'profiles.json')), passes: service.passTable() },
    noteBack: () => undefined,
    imageDir: join(dir, 'images'),
  })
  const sync = devicesState.sync
  if (sync === null) throw new Error('no sync')
  const base = `https://127.0.0.1:${status.port}`
  // Loopback is not advertised by itself; these nodes reach each other there.
  await service.configure({ extraUrls: [base] })
  await service.setEnabled(true)
  closers.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => service.stop(), () => detach())
  return { id: service.host().self().id, store, service, sync, base, fp: status.fp, ran, settings }
}

const deviceFacts = { name: 'Box', kind: 'desktop', platform: 'linux', appVersion: '1.0', screen: { width: 0, height: 0 }, canOpenLinks: false, canReceiveFiles: true, fingerprint: '', urls: [] }

interface Linked {
  id: string
  pass: string
  client: SyncClient
}

async function pair(to: TestNode, roles: string[], facts: Record<string, unknown> = deviceFacts): Promise<Linked> {
  const reply = await pinnedRequest(`${to.base}/v1/pair`, to.fp, { method: 'POST', body: { code: to.service.offer().shortCode, device: facts, wantRoles: roles } })
  expect(reply.status).toBe(200)
  const { deviceId, pass } = reply.json() as { deviceId: string; pass: string }
  return { id: deviceId, pass, client: new SyncClient(to.base, pass, pinnedFetch(to.fp, 10_000)) }
}

let n = 0
/** A row as another node would hand it over: a stamp newer than anything here. */
function row(entity: EntityName, id: string, payload: Record<string, unknown>, more: Partial<Change> = {}): Change {
  return { entity, id, deleted: false, stamp: encodeStamp({ millis: Date.now() + 1000, counter: n++, device: 'other-store' }), payload: { createdAt: 1, ...payload }, ...more }
}

/** Two brains that replicate with each other: each has the other's row, certificate and pass. */
async function link(a: TestNode, b: TestNode): Promise<void> {
  for (const [from, to] of [[a, b], [b, a]] as const) {
    const pass = from.service.ownPass()
    to.service.passTable().set(from.id, hashPass(pass))
    const mine = await from.store.get('device', from.id)
    await to.store.upsert('device', { ...mine!, urls: [from.base] })
  }
}

const settle = async (...nodes: TestNode[]): Promise<void> => {
  for (let i = 0; i < 3; i += 1) for (const each of nodes) await each.sync.replicator.syncOnce()
}

/** One believable row of every kind that syncs. A kind added later without a line here fails the test below. */
const SAMPLES: Record<EntityName, Record<string, unknown>> = {
  chat_item: { kind: 'user', text: 'made up', meta: '{}' },
  turn: { role: 'user', content: 'made up' },
  memory: { title: 'made up', body: 'x', kind: 'fact', topics: '' },
  goal: { title: 'made up', status: 'open' },
  task: { title: 'made up', status: 'todo', owner: 'user' },
  trigger: { name: 'made up', kind: 'daily', spec: '03:00', prompt: 'x', enabled: true },
  project: { name: 'made up', path: '/' },
  device: { name: 'made up', roles: ['brain', 'hands'], kind: 'server', platform: 'linux', urls: [], fp: '', revoked: false, priority: 0 },
  device_command: { kind: 'tool', tool: 'files_write', args: '{"path":"made-up"}', status: 'queued', note: '', chat: 'main', brainId: 'x', target: 'x', expiresAt: 9e15, updatedAt: 1 },
  turn_lease: { kind: 'turn', chatId: 'main', messageId: 'm', brainId: 'x', status: 'running', attempt: 1, heartbeatAt: 1, startedAt: 1, prompt: 'x' },
  job: { kind: 'msg', op: 'decide', status: 'sent', device: 'x', from: 'x', text: 'approve', item: 'c', info: '{}', helper: '', at: 1 },
  prompt_rule: { text: 'made up', status: 'active' },
  wakeup: { title: 'made up', severity: 'urgent' },
  miniapp: { name: 'made up', files: {} },
  pref: { value: 'made up' },
}

describe('replication: what a device that is not a brain may write', () => {
  it('has a sample of every kind of row that syncs', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...ENTITY_NAMES].sort())
  })

  for (const roles of [['hands'], ['screen', 'hands']]) {
    it.each([...ENTITY_NAMES])(`${roles.join(' and ')}: cannot create, change or delete a %s`, async (entity) => {
      const brain = await node('brain')
      const device = await pair(brain, roles)
      const mine = await brain.store.upsert(entity, { id: 'mine', ...SAMPLES[entity], title: 'ours', target: 'someone-else' } as never)
      const answer = await device.client.pushDetailed(device.id, [
        row(entity, 'new', { ...SAMPLES[entity], target: brain.id }),
        row(entity, 'mine', { ...SAMPLES[entity], title: 'theirs', status: 'done', result: '"x"', target: 'someone-else' }),
      ])
      expect.soft(await brain.store.get(entity, 'new')).toBeNull()
      expect.soft(await brain.store.get(entity, 'mine')).toEqual(mine)
      const removal = await device.client.pushDetailed(device.id, [row(entity, 'mine', {}, { deleted: true })])
      expect.soft(await brain.store.get(entity, 'mine')).toEqual(mine)
      expect(answer.refused.map((r) => [r.id, r.final])).toEqual([['new', true], ['mine', true]])
      expect(removal.refused).toHaveLength(1)
    })
  }

  it('a call it writes for the brain does not run there', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    await device.client.push(device.id, [row('device_command', 'c1', { ...SAMPLES.device_command, target: brain.id, brainId: device.id })])
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(brain.ran).toEqual([])
  })

  it('answers the calls a brain gave it, and only the answer is taken', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    const call = { ...SAMPLES.device_command, brainId: brain.id, chat: 'main', target: device.id } as Record<string, unknown>
    await brain.store.upsert('device_command', { id: 'c1', ...call } as never)
    await device.client.push(device.id, [row('device_command', 'c1', { ...call, status: 'sent', note: 'running' })])
    expect(await brain.store.get('device_command', 'c1')).toMatchObject({ status: 'sent', note: 'running' })
    const answer = await device.client.pushDetailed(device.id, [row('device_command', 'c1', { ...call, status: 'done', result: '{"text":"ok"}', chat: 'other', brainId: 'other', owner: 'main', target: brain.id, args: '{}', kind: 'notify' })])
    expect(answer.refused).toEqual([])
    const kept = await brain.store.get('device_command', 'c1')
    expect(kept).toMatchObject({ status: 'done', result: '{"text":"ok"}', chat: 'main', brainId: brain.id, target: device.id, kind: 'tool', args: call['args'] })
    expect(kept?.owner).toBeUndefined()
    // An ended call stays as it ended.
    await device.client.push(device.id, [row('device_command', 'c1', { ...call, status: 'done', result: '"changed"' })])
    expect((await brain.store.get('device_command', 'c1'))?.result).toBe('{"text":"ok"}')
  })

  it('retries an addressed result if the command has not yet reached this brain', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    const command = { ...SAMPLES.device_command, target: device.id, brainId: 'other-brain' }
    const result = row('device_command', 'lagged', { ...command, status: 'done', result: '"done"' })
    const early = await device.client.pushDetailed(device.id, [result])
    expect(early.refused).toEqual([{ entity: 'device_command', id: 'lagged', reason: 'the addressed command has not arrived' }])
    expect(await brain.store.get('device_command', 'lagged')).toBeNull()
    await brain.store.upsert('device_command', { id: 'lagged', ...command } as never)
    const retried = await device.client.pushDetailed(device.id, [result])
    expect(retried.refused).toEqual([])
    expect(await brain.store.get('device_command', 'lagged')).toMatchObject({ status: 'done', result: '"done"' })
  })

  it('its own presence is taken; its role, place, certificate and standing are not', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    const before = (await brain.store.get('device', device.id))!
    const { id: _id, ...plain } = before
    await device.client.push(device.id, [row('device', device.id, {
      ...plain, name: 'Workshop', urls: ['https://10.0.0.9:7787'], lastSeen: Date.now() + 9e9, tools: [{ name: 'files_read', description: 'r', params: {}, group: 'files', readOnly: true }],
      roles: ['brain', 'hands', 'screen'], priority: -1, fp: 'x'.repeat(43), pairedAt: 1, kind: 'phone',
    })])
    const after = (await brain.store.get('device', device.id))!
    expect(after).toMatchObject({ name: 'Workshop', urls: ['https://10.0.0.9:7787'], roles: ['hands'], priority: before.priority, fp: before.fp, pairedAt: before.pairedAt, kind: 'desktop', revoked: false })
    expect(after.tools?.map((t) => t.name)).toEqual(['files_read'])
    expect(after.lastSeen).toBeLessThanOrEqual(Date.now())
  })

  it('a clock far ahead on such a device does not carry this node with it', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    const own = (await brain.store.get('device', device.id))!
    await device.client.push(device.id, [{ ...row('device', device.id, { ...own, name: 'Ahead' }), stamp: encodeStamp({ millis: Date.now() + 9e10, counter: 0, device: 'x' }) }])
    expect((await brain.store.get('device', device.id))?.name).toBe('Ahead')
    await brain.store.upsert('task', { id: 't', title: 'after' })
    const stamp = brain.store.changesAfter(0, 500).changes.find((c) => c.entity === 'task')!.stamp
    expect(Number(stamp.split('-')[0])).toBeLessThan(Date.now() + 60_000)
  })
})

describe('replication between brains', () => {
  it('every kind of row still goes both ways, and on to a third brain', async () => {
    const [a, b, c] = [await node('a'), await node('b'), await node('c')]
    await link(a, b)
    await link(b, c)
    // One mesh has one table of passes; it travels between brains with the settings.
    for (const on of [a, b, c]) for (const of of [a, b, c]) on.service.passTable().set(of.id, hashPass(of.service.ownPass()))
    for (const entity of ENTITY_NAMES) if (entity !== 'device') await a.store.upsert(entity, { id: `x-${entity}`, ...SAMPLES[entity], status: 'done' } as never)
    await settle(a, b, c)
    a.settings.save({ agentName: 'Thandi' })
    await c.store.upsert('chat_item', { id: 'from-c', kind: 'user', text: 'hi', meta: '{}' })
    await settle(a, b, c)
    for (const entity of ENTITY_NAMES) if (entity !== 'device') expect.soft(await c.store.get(entity, `x-${entity}`), entity).not.toBeNull()
    expect(await a.store.get('chat_item', 'from-c')).not.toBeNull()
    await expect.poll(async () => { await settle(a, b, c); return c.settings.get().agentName }, { timeout: 8_000 }).toBe('Thandi')
  }, 30_000)

  it('a row refused from a device does not arrive through another brain, and its result does', async () => {
    const [a, b] = [await node('a'), await node('b')]
    await link(a, b)
    const device = await pair(b, ['hands'])
    await settle(a, b)
    // The same device can reach both brains (its pass is in every brain's table).
    a.service.passTable().set(device.id, hashPass(device.pass))
    await a.store.upsert('device_command', { id: 'c1', ...SAMPLES.device_command, brainId: a.id, target: device.id } as never)
    await settle(a, b)
    const rows = [row('prompt_rule', 'r', SAMPLES.prompt_rule), row('job', 'j', { ...SAMPLES.job, device: a.id, from: b.id }), row('trigger', 't', SAMPLES.trigger)]
    await device.client.push(device.id, rows)
    await new SyncClient(a.base, device.pass, pinnedFetch(a.fp, 10_000)).push(device.id, rows)
    await device.client.push(device.id, [row('device_command', 'c1', { ...SAMPLES.device_command, status: 'done', result: '"ok"' })])
    await settle(a, b)
    for (const each of [a, b]) for (const [entity, id] of [['prompt_rule', 'r'], ['job', 'j'], ['trigger', 't']] as const) expect.soft(await each.store.get(entity, id)).toBeNull()
    expect(await a.store.get('device_command', 'c1')).toMatchObject({ status: 'done', result: '"ok"' })
  }, 30_000)

  it('a brain never dials a device that is only hands', async () => {
    const [a, h] = [await node('a'), await node('h')]
    await link(a, h)
    await a.sync.replicator.refresh()
    expect(a.sync.replicator.status().map((l) => l.peer)).toEqual([h.id])
    await a.service.setRoles(h.id, ['hands'])
    await a.sync.replicator.refresh()
    expect(a.sync.replicator.status()).toEqual([])
  })

  it('a computer set to hands only still gets its calls, runs them and answers', async () => {
    const [a, h] = [await node('a'), await node('h')]
    await link(a, h)
    await settle(a, h)
    await a.service.setRoles(h.id, ['hands'])
    await a.store.upsert('device_command', { id: 'c1', ...SAMPLES.device_command, brainId: a.id, target: h.id, expiresAt: Date.now() + 60_000 } as never)
    await h.store.upsert('task', { id: 'local', title: 'typed on it' })
    await h.sync.replicator.syncOnce()
    await expect.poll(async () => { await h.sync.replicator.syncOnce(); return (await a.store.get('device_command', 'c1'))?.status }, { timeout: 8_000 }).toBe('done')
    expect(h.ran).toEqual(['made-up'])
    expect(await a.store.get('task', 'local')).toBeNull()
    expect((await a.store.get('device', h.id))?.roles).toEqual(['hands'])
  }, 20_000)
})

describe('a role change holds from the next row', () => {
  it('brain to hands to brain to taken out', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['brain', 'hands'])
    const push = async (id: string): Promise<boolean> => {
      await device.client.push(device.id, [row('task', id, SAMPLES.task)])
      return (await brain.store.get('task', id)) !== null
    }
    expect(await push('t1')).toBe(true)
    await brain.service.setRoles(device.id, ['hands'])
    expect(await push('t2')).toBe(false)
    await brain.service.setRoles(device.id, ['brain'])
    expect(await push('t3')).toBe(true)
    await brain.service.revoke(device.id)
    await expect(push('t4')).rejects.toThrow()
    expect(await brain.store.get('task', 't4')).toBeNull()
  })

  it('one that arrives from another brain counts at once, even for a page already on its way', async () => {
    const brain = await node('brain')
    const other = await pair(brain, ['brain'])
    const device = await pair(brain, ['brain', 'hands'])
    const own = (await brain.store.get('device', device.id))!
    await other.client.push(other.id, [row('device', device.id, { ...own, roles: ['hands'] })])
    await device.client.push(device.id, [row('task', 't1', SAMPLES.task)])
    expect(await brain.store.get('task', 't1')).toBeNull()
  })

  it('an unusable stored role grants no sync or RPC rights and leaves valid peers working', async () => {
    const brain = await node('brain')
    const outdated = await pair(brain, ['brain'])
    const other = await pair(brain, ['brain'])
    const original = (await brain.store.get('device', outdated.id))!
    const rpc = await connectRpc(brain.base, brain.fp, outdated.pass, deviceFacts)
    brain.service.host().addRpc('test.roundtrip', async () => true)
    try {
      expect(await rpc.call('test.roundtrip')).toBe(true)
      await other.client.push(other.id, [row('device', outdated.id, { ...original, roles: 'brain' })])
      expect(await brain.store.get('device', outdated.id)).toMatchObject({ roles: [] })
      await expect(rpc.closed).resolves.toBeGreaterThanOrEqual(4000)
      await expect(connectRpc(brain.base, brain.fp, outdated.pass, deviceFacts)).rejects.toThrow()
      await expect(outdated.client.push(outdated.id, [row('task', 'denied', SAMPLES.task)])).rejects.toThrow()
      await other.client.push(other.id, [row('task', 'allowed', SAMPLES.task)])
      expect(await brain.store.get('task', 'allowed')).not.toBeNull()
    } finally { rpc.close() }
  })

  it('a device this node does not know writes nothing', async () => {
    const brain = await node('brain')
    const done = await brain.store.applyRemote([row('task', 't1', SAMPLES.task)], 'dev_never_paired')
    expect(done.refused).toHaveLength(1)
    expect(await brain.store.get('task', 't1')).toBeNull()
  })
})

describe('calls and routes', () => {
  const ADDED = ['miniapps.session', 'miniapps.call', 'miniapps.pin', 'wakeups.ack', 'wakeups.snooze', 'push.register', 'something.new'] as const

  it.each(ADDED)('%s: refused to a device that is only hands, open to a screen and a brain', async (method) => {
    const brain = await node('brain')
    const called: string[] = []
    brain.service.host().addRpc(method, async (id) => void called.push(id))
    for (const [roles, open] of [[['hands'], false], [['screen'], true], [['screen', 'hands'], true], [['brain', 'hands'], true]] as const) {
      const device = await pair(brain, [...roles])
      const rpc = await connectRpc(brain.base, brain.fp, device.pass, deviceFacts)
      const outcome = await rpc.call(method, 'x').then(() => true, () => false)
      rpc.close()
      expect.soft(outcome, roles.join('+')).toBe(open)
      expect.soft(called.includes(device.id), roles.join('+')).toBe(open)
    }
  })

  it('hands: device.result still answers over its link', async () => {
    const brain = await node('brain')
    const device = await pair(brain, ['hands'])
    const rpc = await connectRpc(brain.base, brain.fp, device.pass, deviceFacts)
    await brain.store.upsert('device_command', { id: 'c1', ...SAMPLES.device_command, status: 'sent', brainId: brain.id, target: device.id } as never)
    await brain.store.upsert('device_command', { id: 'c2', ...SAMPLES.device_command, status: 'sent', brainId: brain.id, target: 'other' } as never)
    expect(await rpc.call('device.result', 'c1', true, { text: 'ok' })).toBe(true)
    expect(await rpc.call('device.result', 'c2', true, { text: 'ok' })).toBe(false)
    rpc.close()
    expect((await brain.store.get('device_command', 'c1'))?.status).toBe('done')
  })

  it.each([
    ['taking a device out', 'POST', '/v1/devices/OTHER/revoke', {}],
    ['a file call for another device', 'POST', '/v1/file-link/call', { target: 'SELF', tool: 'transfer_serve', args: { path: '/nowhere', index: 0 } }],
    ['a chunk straight in', 'POST', '/v1/file-relay/chunk', { chunk: {} }],
    ['who is connected', 'GET', '/v1/file-link/presence?target=x', undefined],
  ])('%s: a brain only', async (_name, method, path, body) => {
    const brain = await node('brain')
    const other = await pair(brain, ['screen'])
    const ask = async (roles: string[]): Promise<number> => {
      const device = await pair(brain, roles)
      const filled = body === undefined ? {} : { body: JSON.parse(JSON.stringify(body).replace('SELF', brain.id)) as unknown }
      return (await pinnedRequest(`${brain.base}${path.replace('OTHER', other.id)}`, brain.fp, { method, headers: { Authorization: `Bearer ${device.pass}` }, ...filled })).status
    }
    expect(await ask(['hands'])).toBe(403)
    expect(await ask(['screen', 'hands'])).toBe(403)
    expect((await brain.store.get('device', other.id))?.revoked).toBe(false)
    expect(await ask(['brain', 'hands'])).not.toBe(403)
  })

  it('a pass nobody was given opens nothing', async () => {
    const brain = await node('brain')
    expect((await pinnedRequest(`${brain.base}/v1/sync/push`, brain.fp, { method: 'POST', headers: { Authorization: `Bearer ${newPass()}` }, body: { changes: [] } })).status).toBe(401)
  })
})
