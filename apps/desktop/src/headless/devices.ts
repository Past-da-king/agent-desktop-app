/**
 * The headless node as a Devices node: the same DevicesService the desktop app runs (main/devices/service.ts), as a
 * device of kind 'server' with no screen. It serves /v1/health, pairing, /v1/rpc (every app-contract handler the
 * runtime registered, through the shared handler registry), /v1/devices and /v1/file. No web UI is served.
 */
import { dirname, join } from 'node:path'

import { accountLabels } from '@agent/core'

import { platformOf } from '../main/devices/facts'
import { findSidecar } from '../main/devices/net'
import { registerMediaFetch } from '../main/media/fetch'
import { attachDevicesSync } from '../main/devices/attach'
import { registerRelay, rolesFromStore } from '../main/devices/relay'
import { registerWakeupRpc, WakeDeviceReports } from '../main/wakeups/bridge'
import { getWakeups } from '../main/wakeups/service'
import { devicesState } from '../main/devices/sync'
import { readConfig, writeConfig } from './node-config'
import { BrainUrlRefresher } from './brain-urls'
import { pinnedFetch } from '../main/devices/pinned-fetch'

/** How often node.json's brain addresses are checked (once a minute: a dead one is proven dead over ten). */
const BRAIN_CHECK_MS = 60_000
const BRAIN_PROBE_MS = 6_000
import { PASS_SECRET } from './pair'
import { existsSync, readFileSync } from 'node:fs'

import { DeviceToolHost } from '../main/devices/device-tool-host'
import { Apns, type ApnsDeps } from '../main/devices/apns'
import { DevicesService, setDevicesService } from '../main/devices/service'
import type { DeviceFacts } from '../main/devices/types'
import type { HeadlessRuntime } from './runtime'
import { WHATSAPP_PHONE_RPC } from './whatsapp'

export interface HeadlessDevicesOptions {
  name: string
  version: string
  listen: string
  port: number
  /** Extra addresses that reach this node (a public name, an overlay address), as https URLs. */
  extraUrls?: string[]
  /** Tests only: let relay.fetch reach a local fake page. */
  relayLoopback?: boolean
}

/** What the headless node says about itself when it pairs (protocol s3): a server, no screen. */
export function headlessFacts(name: string, version: string, urls: string[], fp: string): DeviceFacts {
  return {
    name,
    kind: 'server',
    platform: platformOf(process.platform),
    appVersion: version,
    screen: { width: 0, height: 0 },
    canOpenLinks: false,
    canReceiveFiles: false,
    fingerprint: fp,
    urls,
  }
}

/**
 * Ready = some AI account can run a turn now: a plan whose login works, or an API account with its key. A plan with
 * a dead login is not ready (12 Nov 2026): the phone picks the first ready brain, and one that cannot answer must not
 * be picked.
 */
export function canRunTurns(runtime: HeadlessRuntime): boolean {
  if (runtime.accounts.all().some((a) => (a.kind === 'api' ? a.hasKey : runtime.cli.signedIn(a.kind, a.id)))) return true
  return runtime.settings.get().hasKey
}

export async function startHeadlessDevices(runtime: HeadlessRuntime, options: HeadlessDevicesOptions): Promise<DevicesService> {
  // A server is there to run things: on its first start it lends its shell and code tools too (shell is off by
  // default on a desktop). The person can switch any group off again; that choice is kept.
  const configFile = join(runtime.dataDir, 'devices', 'config.json')
  const firstStart = !existsSync(configFile) || !/"shell"/.test(readFileSync(configFile, 'utf8'))
  if (runtime.settings.get().devicesShareGroups?.['shell'] === undefined) {
    runtime.settings.save({ devicesShareGroups: { ...runtime.settings.get().devicesShareGroups, shell: true } })
  }
  let service: DevicesService | null = null
  const lent = new DeviceToolHost({
    tools: () => runtime.mainTools,
    context: (signal, command) => runtime.runner.recordedDeviceToolContext(signal, command),
    shared: () => (service === null ? { browser: true, files: true, notifications: false, approval: false, shell: false } : service.shareGroups()),
    inbox: join(runtime.dataDir, 'attachments', 'received'),
    ranDir: join(runtime.dataDir, 'devices', 'ran-commands'),
    log: (message, detail) => runtime.logger.info(message, detail),
  })
  service = new DevicesService({
    userData: runtime.dataDir,
    store: runtime.store,
    secrets: runtime.secrets,
    registry: runtime.registry,
    appVersion: options.version,
    nodeName: () => options.name,
    platform: process.platform,
    // A node whose own disk is full cannot save a message: it is not ready, and the phone moves down the order.
    ready: () => canRunTurns(runtime) && !runtime.disk.blocked(),
    busy: () => runtime.busy(),
    // No web UI on a server: /app/ answers that there is nothing here.
    rendererDir: join(runtime.dataDir, 'no-web-ui'),
    emitWindow: () => undefined,
    log: (message, detail) => runtime.logger.info(message, detail),
    kind: 'server',
    canOpenLinks: false,
    canReceiveFiles: false,
    // The optional overlay helper ships next to agent-node.mjs in the tarball (scripts/build-headless.mjs).
    sidecar: () => findSidecar({ dirs: process.argv[1] !== undefined ? [dirname(process.argv[1])] : [] }),
    // The brains it paired with sign in before their rows replicate here (their first push brings them).
    knownPeer: (id) => (readConfig(runtime.dataDir).brains.some((brain) => brain.id === id) ? ['brain', 'hands'] : null),
    // Its own tools (browser, files, shell, code) for the agents on the person's other devices (s11).
    deviceTools: lent,
    openUrl: async (url) => {
      await runtime.actions.openUrl(url)
    },
    notify: (title, body) => runtime.actions.notify(title, body),
    // The extra addresses live in node.json too (agent-node config --url): keep both the same.
    onExtraUrls: (urls) => {
      const config = readConfig(runtime.dataDir)
      if (JSON.stringify(config.publicUrls) !== JSON.stringify(urls)) writeConfig(runtime.dataDir, { ...config, publicUrls: urls })
    },
  })
  const node = service
  node.host().addRpc(WHATSAPP_PHONE_RPC, (deviceId, args) => runtime.receivePhoneWhatsAppMessage(deviceId, args[0]))
  registerMediaFetch(node.host(), { get: (token) => runtime.shownMedia.get(token) })
  node.registerIpc(runtime.ipcMain)
  // iPhone push (APNs): the signing key is read from the Vault on each use, never from a file or the environment.
  const apns = new Apns({
    host: node.host(),
    store: runtime.store as unknown as ApnsDeps['store'],
    paired: (id) => node.list().some((row) => row.id === id && !row.revoked),
    credentials: () => {
      const p8 = runtime.vault.resolve('apns-hina-agent')
      const keyId = runtime.vault.resolve('apns-hina-agent-keyid')
      if ('error' in p8 || 'error' in keyId) return null
      return { p8: p8.value, keyId: keyId.value.trim() }
    },
    dir: join(runtime.dataDir, 'devices'),
    log: (message, detail) => runtime.logger.info(message, detail),
  })
  const stopApns = apns.start()
  // The agent's Devices tools (tools/app-control.ts) find the node here, as on the desktop.
  setDevicesService(node)
  // Replication, the bundle, device commands, shared tools and turn failover (devices/attach.ts), as on the desktop.
  const detach = attachDevicesSync(node, {
    store: runtime.store,
    bundle: {
      settings: runtime.settings,
      secrets: runtime.secrets,
      profiles: runtime.apps.profiles,
      learned: runtime.learned,
      connected: runtime.connectedApps,
      vault: runtime.vault,
      passes: node.passTable(),
      projects: () => runtime.store.list('project'),
      answeredForYou: async () => (await runtime.acts.list()).map(({ at, asker, summary, decision, reason, undone }) => ({ at, asker, summary, decision, reason, undone: undone > 0 })),
      accountLabels: async () => accountLabels(await runtime.cli.status(runtime.accounts.all())),
    },
    ...runtime.devicesHooks,
    pairedPass: () => runtime.secrets.get(PASS_SECRET),
    imageDir: join(runtime.dataDir, 'attachments', 'from-devices'),
    log: (line) => runtime.logger.info(line),
    // The brains this node paired with, until their device rows replicate here.
    extraPeers: () => readConfig(runtime.dataDir).brains.map((brain) => ({ id: brain.id, name: brain.name, urls: brain.urls, fp: brain.fp })),
  })
  // This node's own disk filling up (27 Nov 2026): a phone talking to it is handed to the next brain at once, and every
  // paired device hears why, instead of each message failing with a disk-full error.
  const offDisk = runtime.diskWatch.onChangeState((state) => {
    if (state.blocked) node.handbackScreens()
    node.stateChanged()
  })
  // node.json's brain addresses follow their replicated device rows, without a restart (brain-urls.ts).
  const brainUrls = new BrainUrlRefresher({
    dataDir: runtime.dataDir,
    rows: () => runtime.store.list('device'),
    probe: async (url, fp) => {
      const res = await pinnedFetch(fp, BRAIN_PROBE_MS)(`${url.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(BRAIN_PROBE_MS) })
      return res.ok
    },
    log: (line, detail) => runtime.logger.info(line, detail),
  })
  const offRows = runtime.store.onChange((change) => {
    if (change?.entity === 'device') void brainUrls.refresh()
  })
  const brainTimer = setInterval(() => void brainUrls.probeOthers().then(() => brainUrls.refresh()).catch(() => undefined), BRAIN_CHECK_MS)
  brainTimer.unref()
  void brainUrls.refresh()
  runtime.onStop(async () => {
    offDisk()
    clearInterval(brainTimer)
    offRows()
    detach()
    stopApns()
    setDevicesService(null)
    await node.stop()
  })
  // `agent-node pair` while this node runs: take the brain's bundle (settings, accounts, keys) now.
  runtime.ipcMain.handle(JOIN_CHANNEL, async (_event, url, fp) => {
    if (typeof url !== 'string' || typeof fp !== 'string') throw new Error('Which node to join?')
    return joinNow(runtime.dataDir, url, fp)
  })
  // This node fetches pages for the person's other nodes too (relay.fetch).
  registerRelay(node.host(), {
    store: runtime.store,
    rolesOf: rolesFromStore(runtime.store),
    ...(options.relayLoopback === true ? { allowLoopback: true } : {}),
    log: (message, detail) => runtime.logger.info(message, detail),
  })
  // Wake-ups: a phone answers and reports here too, and hears wake-ups from this node when the computer is off.
  registerWakeupRpc(node.host(), { service: getWakeups, reports: new WakeDeviceReports(), nameOf: async (id) => (await runtime.store.get('device', id))?.name ?? 'a device' })
  // Events the window would get go to paired devices too (only the ones they may hear).
  runtime.ipc.onEvent((channel, payload) => node.broadcast(channel, payload))
  // Where it listens is set before it starts, so it starts listening once, there.
  await node.configure({ listen: options.listen, port: options.port })
  await node.start()
  // node.json's addresses and the ones set since (devices_addresses, Settings) are one list: a start must not drop
  // an address added while it ran (26 Nov 2026: a relay address set with devices_addresses was lost on restart).
  const given = options.extraUrls ?? []
  const kept = node.status().extraUrls
  const extra = [...given, ...kept.filter((url) => !given.includes(url))]
  if (extra.length > 0 && JSON.stringify(extra) !== JSON.stringify(kept)) await node.setExtraUrls(extra)
  else if (extra.length > 0 && JSON.stringify(extra) !== JSON.stringify(given)) writeConfig(runtime.dataDir, { ...readConfig(runtime.dataDir), publicUrls: extra })
  // A headless node exists to be reached: it always listens (on loopback unless told otherwise).
  if (!node.isEnabled()) await node.setEnabled(true)
  if (firstStart) await node.setShareGroup('shell', true)
  // A pairing made while it was stopped: take that brain's bundle now.
  const pending = readConfig(runtime.dataDir).join
  if (pending !== null) await joinNow(runtime.dataDir, pending.url, pending.fp).catch(() => false)
  // What a crash or a restart cut off runs again, once (runtime/turns.ts), now that this node knows its device id.
  void runtime.leases.recover().catch(() => 0)
  return node
}

/** The control channel `agent-node pair` uses to hand a fresh pairing to the running node. */
export const JOIN_CHANNEL = 'agent:devices.join'

async function joinNow(dataDir: string, url: string, fp: string): Promise<boolean> {
  const sync = devicesState.sync
  if (sync === null) return false
  const ok = await sync.joinFrom(url, fp)
  if (ok) {
    const config = readConfig(dataDir)
    if (config.join !== null) writeConfig(dataDir, { ...config, join: null })
  }
  return ok
}
