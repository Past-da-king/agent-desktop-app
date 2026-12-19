/**
 * registerDevicesSync end to end: two brains on pinned HTTPS, wired the way the node server wires them. Rows
 * replicate both ways, and a key and a setting added on one brain reach the other through the bundle.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, keyNameFor } from '@agent/core'

import { Store } from '../src/main/db'
import { Secrets } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { ProfileStore } from '../src/main/apps/profiles'
import { fingerprintOf } from '../src/main/devices/pinned-fetch'
import { TransferInbox, TransferSource } from '../src/main/devices/file-transfer'
import { registerDevicesSync, type DevicesSync } from '../src/main/devices/sync'
import { readLiveLocations } from '../src/main/devices/live-location'
import { buildSystemPrompt as buildPrompt } from '../src/main/runtime/prompt'
import { facts, startTestHost } from './devices-host'
import { waitFor } from '../../../packages/core/test/helpers'


function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function makeCert(dir: string, name: string): { key: string; cert: string; fp: string } {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=agent-node', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.pem`)], { stdio: 'ignore' })
  const cert = readFileSync(join(dir, `${name}.pem`), 'utf8')
  return { key: readFileSync(join(dir, `${name}.key`), 'utf8'), cert, fp: fingerprintOf(new X509Certificate(cert).raw) }
}

const plain = { isEncryptionAvailable: () => false, encryptString: (t: string) => Buffer.from(t), decryptString: (b: Buffer) => b.toString('utf8') }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

describe.skipIf(!hasOpenssl())('registerDevicesSync', () => {
  it('two brains on pinned HTTPS share rows both ways and a new key reaches the other brain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-mesh-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ids = ['dev_a', 'dev_b'] as const
    const certs = { dev_a: makeCert(dir, 'a'), dev_b: makeCert(dir, 'b') }
    const nodes: Record<string, { store: Store; settings: SettingsStore; secrets: Secrets; sync: DevicesSync; url: string }> = {}
    const hosts = await Promise.all(ids.map((id) => startTestHost(id, facts(id), certs[id])))
    for (const host of hosts) cleanups.push(() => host.close())

    for (const [i, id] of ids.entries()) {
      const host = hosts[i]!
      for (const other of ids) host.passes.set(`pass-${other}`, { deviceId: other, node: true })
      const store = new Store(':memory:')
      const settings = new SettingsStore(join(dir, `${id}-settings.json`))
      const secrets = new Secrets(join(dir, `${id}-secrets`), plain)
      // Both know both (as after pairing): brains, with addresses and pinned fingerprints.
      for (const [j, other] of ids.entries()) {
        await store.upsert('device', { id: other, name: other, kind: 'desktop', platform: 'linux', roles: ['brain'], priority: j, urls: [hosts[j]!.url], fp: certs[other].fp, facts: {}, pairedAt: 1, lastSeen: 1, revoked: false })
      }
      const sync = registerDevicesSync(host, {
        store,
        pass: () => `pass-${id}`,
        bundle: { settings: { get: () => settings.get(), save: (p) => settings.save(p), onChange: (l) => settings.onChange(() => l()) }, secrets, profiles: new ProfileStore(join(dir, `${id}-profiles.json`)) },
        noteBack: () => undefined,
      })
      cleanups.push(() => {
        sync.stop()
        store.close()
      })
      nodes[id] = { store, settings, secrets, sync, url: host.url }
    }
    const a = nodes['dev_a']!
    const b = nodes['dev_b']!
    const t = new Date().toISOString()
    expect(await hosts[0]!.rpc.get('device.location_live')!('phone-proof', [{ lat: -29, lng: 30, timestamp: t }])).toBe(true)
    expect(readLiveLocations(undefined, 'phone-proof').at(-1)).toMatchObject({ device: 'phone-proof', lat: -29, lng: 30 })

    await a.store.upsert('task', { title: 'Made on A' })
    await waitFor(async () => (await b.store.list('task')).some((t) => t.title === 'Made on A'), 10_000)
    await b.store.upsert('task', { title: 'Made on B' })
    await waitFor(async () => (await a.store.list('task')).some((t) => t.title === 'Made on B'), 10_000)

    // A key and a name added on A: B sees the new bundle version on its next pull and takes it.
    a.settings.save({ userName: 'Sam', accounts: [{ id: 'k1', label: 'Key', kind: 'api', provider: 'openai', model: 'm', hasKey: true }] })
    a.secrets.set(keyNameFor('k1'), 'sk-test-mesh-key')
    a.sync.keeper.check()
    // A row change wakes the long poll, so the new version rides on the next answer.
    await a.store.upsert('task', { title: 'Nudge' })
    await waitFor(() => b.secrets.get(keyNameFor('k1')) === 'sk-test-mesh-key', 10_000)
    expect(b.settings.get().userName).toBe('Sam')
    expect(b.settings.get().accounts[0]).toMatchObject({ id: 'k1', hasKey: true })

    // Origin as the runner asks for it.
    expect(a.sync.selfOrigin()).toMatchObject({ deviceId: 'dev_a', kind: 'desktop' })
    await a.store.upsert('chat_item', { kind: 'user', text: 'hi', meta: JSON.stringify({ origin: { deviceId: 'dev_phone', name: 'Test Phone', kind: 'phone', platform: 'android', screenWidth: 390, canOpenLinks: true, canReceiveFiles: false } }) })
    const line = await a.sync.originLine('main')
    expect(line).toContain('Test Phone')
    const prompt = buildPrompt({ settings: DEFAULT_SETTINGS, now: new Date(0), platform: 'linux', memories: [], goals: [], tasks: [], latestUserText: 'hi', deviceLine: line, timeZone: 'UTC' })
    expect(prompt).toContain('THE DEVICE THE USER IS ON')
    expect(prompt).toContain('cannot receive files')
    expect(buildPrompt({ settings: DEFAULT_SETTINGS, now: new Date(0), platform: 'linux', memories: [], goals: [], tasks: [], latestUserText: 'hi', timeZone: 'UTC' })).not.toContain('THE DEVICE THE USER IS ON')
  }, 30_000)
})

it.skipIf(!hasOpenssl())('routes 50 MB from one registered node through another to its connected fake phone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-relay-mesh-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const ids = ['relay_a', 'relay_b'] as const
  const certs = { relay_a: makeCert(dir, 'a'), relay_b: makeCert(dir, 'b') }
  const hosts = await Promise.all(ids.map((id) => startTestHost(id, facts(id), certs[id])))
  for (const host of hosts) cleanups.push(() => host.close())
  const syncs: DevicesSync[] = []
  for (const [i, id] of ids.entries()) {
    const host = hosts[i]!
    for (const other of ids) host.passes.set('pass-' + other, { deviceId: other, node: true })
    const store = new Store(':memory:')
    const settings = new SettingsStore(join(dir, id + '-settings.json'))
    const secrets = new Secrets(join(dir, id + '-secrets'), plain)
    for (const [j, other] of ids.entries()) await store.upsert('device', { id: other, name: other, kind: 'desktop', platform: 'linux', roles: ['brain'], priority: j, urls: [hosts[j]!.url], fp: certs[other].fp, facts: {}, pairedAt: 1, lastSeen: 1, revoked: false })
    const sync = registerDevicesSync(host, {
      store, pass: () => 'pass-' + id, imageDir: join(dir, id, 'from'),
      bundle: { settings: { get: () => settings.get(), save: (p) => settings.save(p), onChange: (l) => settings.onChange(() => l()) }, secrets, profiles: new ProfileStore(join(dir, id + '-profiles.json')) },
      noteBack: () => undefined,
    })
    syncs.push(sync)
    cleanups.push(() => { sync.stop(); store.close() })
  }
  const receiver = new TransferInbox(join(dir, 'phone'))
  const b = hosts[1]!
  b.connected.add('phone')
  b.facts.set('phone', { ...facts('Phone', { kind: 'phone', platform: 'android' }), tools: [{ name: 'receive_file', description: '', params: {}, group: 'files', readOnly: false }] })
  let seen = 0
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    const events = b.events.filter((event) => event.name === 'device.command' && event.deviceId === 'phone')
    const event = events[seen++]
    if (event === undefined) { seen--; return }
    busy = true
    const payload = event.payload as { id: string; args: Parameters<TransferInbox['receive']>[0] }
    void receiver.receive(payload.args).then((reply) => b.rpc.get('device.result')?.('phone', [payload.id, true, reply])).finally(() => { busy = false })
  }, 5)
  cleanups.push(() => clearInterval(timer))
  const source = join(dir, 'large.bin')
  writeFileSync(source, Buffer.alloc(50 * 1024 * 1024, 71))
  const transfer = await syncs[0]!.transfers.enqueue(source, 'phone', 'large.bin')
  expect(hosts[0]!.isConnected('phone')).toBe(false)
  await syncs[0]!.transfers.tick()
  expect(['active', 'delivered']).toContain((await syncs[0]!.transfers.status(transfer.id)).status)
  await waitFor(async () => (await syncs[0]!.transfers.status(transfer.id)).status === 'delivered', 60000)
}, 90000)

it.skipIf(!hasOpenssl())('pulls a 20 MB file off the connected fake phone, chunk by chunk, the same frame the other way', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-pull-mesh-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const certs = { pull_a: makeCert(dir, 'a') }
  const host = await startTestHost('pull_a', facts('pull_a'), certs.pull_a)
  cleanups.push(() => host.close())
  const store = new Store(':memory:')
  const settings = new SettingsStore(join(dir, 'a-settings.json'))
  const secrets = new Secrets(join(dir, 'a-secrets'), plain)
  await store.upsert('device', { id: 'pull_a', name: 'pull_a', kind: 'desktop', platform: 'linux', roles: ['brain'], priority: 0, urls: [host.url], fp: certs.pull_a.fp, facts: {}, pairedAt: 1, lastSeen: 1 })
  const sync = registerDevicesSync(host, {
    store, pass: () => 'pass-a', imageDir: join(dir, 'a', 'from'),
    bundle: { settings: { get: () => settings.get(), save: (p) => settings.save(p), onChange: (l) => settings.onChange(() => l()) }, secrets, profiles: new ProfileStore(join(dir, 'a-profiles.json')) },
    noteBack: () => undefined,
  })
  cleanups.push(() => { sync.stop(); store.close() })
  // The phone: its two tools are the ones its Kotlin code has, and its answers are the ones it sends.
  const phoneFiles = join(dir, 'phone-files')
  mkdirSync(phoneFiles, { recursive: true })
  const media = join(phoneFiles, 'video.mp4')
  const bytes = Buffer.alloc(20 * 1024 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 53 + 7) % 251
  writeFileSync(media, bytes)
  const source = new TransferSource()
  host.connected.add('phone')
  host.facts.set('phone', { ...facts('Phone', { kind: 'phone', platform: 'android' }), tools: [
    { name: 'receive_file', description: '', params: {}, group: 'files', readOnly: false },
    { name: 'transfer_serve', description: '', params: {}, group: 'files', readOnly: true },
  ] })
  let seen = 0
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    const events = host.events.filter((event) => event.name === 'device.command' && event.deviceId === 'phone')
    const event = events[seen++]
    if (event === undefined) { seen--; return }
    busy = true
    const payload = event.payload as { id: string; tool: string; args: Record<string, unknown> }
    const answer = payload.tool === 'transfer_serve'
      ? source.read(String(payload.args['path']), Number(payload.args['index']))
      : Promise.reject(new Error('a pull must not put chunks'))
    void answer.then((reply) => host.rpc.get('device.result')?.('phone', [payload.id, true, reply])).finally(() => { busy = false })
  }, 5)
  cleanups.push(() => clearInterval(timer))
  const landed = join(dir, 'pulled', 'video.mp4')
  const transfer = await sync.transfers.pull('phone', media, landed)
  for (let i = 0; i < 200; i++) {
    await sync.transfers.tick()
    if ((await sync.transfers.status(transfer.id)).status !== 'queued' && (await sync.transfers.status(transfer.id)).status !== 'active') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const done = await sync.transfers.status(transfer.id)
  expect(done.status).toBe('delivered')
  expect(done.bytes).toBe(bytes.length)
  const saved = readFileSync(landed)
  expect(saved.length).toBe(bytes.length)
  expect(createHash('sha256').update(saved).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'))
}, 120_000)
