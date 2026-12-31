import { acceptLiveLocation } from './live-location'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { runFileReceive, runReceiveFile, runServeFile } from './device-tool-host'
import { TransferEngine } from './transfer-engine'
import { makeTransferLink, registerTransferLink } from './transfer-link'
import type { RequestSource } from '../../shared/request-source'
/**
 * Workstream B plugged into a running node server (docs/devices-protocol.md s6-s8), in one call:
 *
 *   const sync = registerDevicesSync(host, { store, pass, bundle, leases, noteBack })
 *
 * It adds the sync and bundle routes, starts replicating with every other brain or hands device, delivers device
 * commands (and their `device.ack` RPC), and turns on failover for the turn leases. `sync.stop()` when Devices is
 * switched off. Turn leases and crash resume run without it (Devices off); this only adds the parts that need
 * other devices.
 */
import type { DataChange, DeviceRow, JsonObject, PeerClock, Tool, ToolContext } from '@agent/core'

import { appClock } from '../clock/app-clock'

import type { DataStore } from '../runtime/data'
import { rankedBrains, type TurnLeases } from '../runtime/turns'
import { BundleKeeper, pullBundle, pushBundle, readBundle, registerBundle, type BundleSources } from './bundle'
import { DeviceCommands } from './commands'
import { DeviceToolHub, DeviceToolRunner } from './device-tools'
import { originFromFacts, originLine, latestOrigin } from './origin'
import { pinnedFetch } from './pinned-fetch'
import { closeKeptAgents } from './socks'
import { mergePeers, Replicator, registerSyncRoutes, type PeerTarget, type ReplicaStore } from './replicate'
import type { DevicesHost, DeviceTool, DeviceToolResult, MessageOrigin } from './types'

export interface DevicesSyncDeps {
  /** The local database (db.ts Store). */
  store: ReplicaStore & DataStore & { onChange(listener: (change: DataChange) => void): () => void; setPairingBrain?: (check: (id: string) => boolean) => void }
  /** This node's own pass (from pairing, valid at every brain), or null before it has one. */
  pass: () => string | null
  /** A replication link went up or down. */
  onLinkState?: () => void
  /**
   * A link stopped working, once per change (devices/link-heal.ts): the reason, and how long it had been quiet. The
   * node looks at its own network from this, and a long quiet followed by a failure is read as a wake.
   */
  onUnreachable?: (peer: PeerTarget, info: { reason: string; sinceLastOk: number | null }) => void
  /** Where the bundle's parts live (settings, secrets, profiles, learned apps, rules, pass table). */
  bundle: Omit<BundleSources, 'local'>
  /** The app's turn leases (runtime/turns.ts), so another brain can take over a turn here, and the other way. */
  leases?: TurnLeases
  /**
   * Tell the run that made a device command (`owner`: main, chat:<id>, routine, helper:<id>) what came of it, late.
   * Only that run hears it; one that has ended gets a note on its card instead. No owner: the chat.
   */
  noteBack: (chat: string, text: string, owner?: string) => void | Promise<void>
  /** This node's own tools other devices may use (s11): the helpers' toolset. Filtered by `shareGroups`. */
  localTools?: () => Tool[]
  /**
   * This node's lent tools as DevicesService runs them for a brain over the link (DeviceToolHost): what its own row
   * lists, and how a command from a replicated row runs, so both ways run the same tools once.
   */
  lent?: {
    catalogue: () => DeviceTool[]
    run: (command: unknown) => Promise<DeviceToolResult>
    /** The brain this node's link serves now, or null. */
    servingTo: () => string | null
  }
  /** Settings devicesShareGroups and devicesPreferred. */
  shareGroups?: () => Partial<Record<string, boolean>>
  preferred?: () => Partial<Record<string, string>>
  /** How a tool another brain runs here reaches the person on this node (ask_user, request_approval, notify). */
  context?: (chat: string, signal: AbortSignal, owner?: string, request?: RequestSource) => Partial<ToolContext>
  /** Where pictures from other devices are saved. */
  imageDir?: string
  log?: (line: string) => void
  /**
   * Peers known before their device rows arrive: the brain a node just paired with. Replicating with it brings the
   * rows; once a row is here its addresses go first, and these are still tried after them (mergePeers).
   */
  extraPeers?: () => PeerTarget[]
  /** This node's corrected clock (main/clock/app-clock.ts): sync answers report it, link answers feed it. */
  clock?: PeerClock
}

export interface DevicesSync {
  replicator: Replicator
  keeper: BundleKeeper
  commands: DeviceCommands
  /** Shared device tools (s11): devices_list, device_tool and the router. */
  tools: DeviceToolHub
  transfers: TransferEngine
  startTransfers(): void
  stopTransfers(): void
  /** This node's device id, as other nodes know it. */
  selfId(): string
  /** Is that device connected to this node now (it dialled in: a server behind a userspace VPN does)? */
  isConnected(id: string): boolean
  /** The origin for a message typed on this node (runner devices.selfOrigin). */
  selfOrigin(): MessageOrigin
  /** The prompt's device line for a chat (runner devices.originLine). */
  originLine(chat: string): Promise<string>
  /** Right after pairing with a brain: take its bundle as ours (the mesh wins over a fresh install). */
  joinFrom(url: string, fp: string): Promise<boolean>
  stop(): void
}

const HEALTH_TIMEOUT_MS = 3_000

/**
 * The running DevicesSync, for the parts of the app that ask "is Devices on?" (index.ts: the runner's origin and
 * device line, the open_url / send_file tools, turn lease ids). The node server sets it when Devices is switched on
 * (`devicesState.sync = registerDevicesSync(host, deps)`) and back to null when it is switched off.
 */
export const devicesState: { sync: DevicesSync | null } = { sync: null }

/** Where this install remembers its device id, so a restart knows its own leases before Devices is attached. */
export const SELF_ID_KEY = 'devices_self_id'

/**
 * Every id this brain has written leases under: its install id, and the device id it had with Devices on. Turn
 * leases are recovered on start, before the node server attaches, so the device id must come from the store.
 */
export function ownBrainIds(store: { deviceId: string; localValue(key: string): string | null }): string[] {
  const device = store.localValue(SELF_ID_KEY)
  return device === null || device === '' ? [store.deviceId] : [store.deviceId, device]
}

export function registerDevicesSync(host: DevicesHost, deps: DevicesSyncDeps): DevicesSync {
  host.addRpc('device.location_live', async (deviceId, args) => { acceptLiveLocation(deviceId, args[0]); return true })
  const store = deps.store
  store.setLocalValue(SELF_ID_KEY, host.self().id)
  store.setPairingBrain?.(id => deps.extraPeers?.().some(peer => peer.id === id && peer.fp !== '') ?? false)
  const keeper = new BundleKeeper({ ...deps.bundle, local: store })
  keeper.watch()
  const clock = deps.clock ?? appClock
  registerSyncRoutes(host, store, () => keeper.version(), clock)
  const offBundle = registerBundle(host, { keeper, devices: () => store.list('device') })

  // Our bundle version each peer last took from us (a push), so a version goes to a peer once.
  const pushedTo = new Map<string, string>()
  const replicator = new Replicator({
    store,
    selfId: () => host.self().id,
    ...(deps.extraPeers === undefined
      ? {}
      : {
          peers: async () => mergePeers(await store.list('device'), deps.extraPeers?.() ?? [], host.self().id, store.deletedIds?.('device')),
        }),
    pass: deps.pass,
    rawClock: () => clock.rawNow(),
    onPeerTime: (peer, time) => {
      clock.sample({ peer: peer.id, name: peer.name, ...time })
    },
    ...(deps.onLinkState === undefined ? {} : { onLinkState: deps.onLinkState }),
    ...(deps.onUnreachable === undefined ? {} : { onUnreachable: deps.onUnreachable }),
    onBundleVersion: async (peer, _version, url) => {
      const pass = deps.pass()
      if (pass === null) return false
      const bundle = await readBundle(url, pass, pinnedFetch(peer.fp, 15_000))
      if (bundle === null) return false
      keeper.apply(bundle)
      return true
    },
    // A peer whose bundle differs from ours may be one that cannot reach us to read it: give it ours. It keeps
    // whichever is newer, so this never undoes a newer change on the other side.
    afterPull: (peer, version, url) => {
      const pass = deps.pass()
      const own = keeper.version()
      if (pass === null || own === '' || own === version || pushedTo.get(peer.id) === own) return
      pushedTo.set(peer.id, own)
      void pushBundle(keeper, url, pass, pinnedFetch(peer.fp, 15_000)).catch(() => {
        if (pushedTo.get(peer.id) === own) pushedTo.delete(peer.id)
        return false
      })
    },
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  replicator.start()

  const commands = new DeviceCommands({ store, selfId: () => host.self().id, noteBack: deps.noteBack })
  commands.attach(host)

  const local = deps.localTools ?? (() => [])
  const transferRoot = deps.imageDir === undefined ? join(tmpdir(), 'agent-file-transfers', host.self().id) : join(dirname(deps.imageDir), 'file-transfers')
  // ONE transfer engine per node: pushes and pulls for every device, its records on disk so a restart carries on.
  let engine: TransferEngine | null = null
  const tools = new DeviceToolHub({
    store,
    selfId: () => host.self().id,
    transfers: () => engine,
    localTools: local,
    noteBack: deps.noteBack,
    ...(deps.shareGroups === undefined ? {} : { shareGroups: deps.shareGroups }),
    ...(deps.preferred === undefined ? {} : { preferred: deps.preferred }),
    ...(deps.imageDir === undefined ? {} : { imageDir: deps.imageDir }),
    // Another node counts as online while its replication link is up.
    reachable: (id) => replicator.status().some((link) => link.peer === id && link.ok),
    // A phone another brain holds is reached through that brain while this node has a working link to one.
    relayUp: () => replicator.status().some((link) => link.ok) || (deps.lent?.servingTo() ?? null) !== null,
    ...(deps.lent === undefined ? {} : { lentCatalogue: deps.lent.catalogue }),
  })
  tools.attach(host)
  // Device names for the transfer's own reason lines ("Waiting for Tarryn's A35 to come online").
  const names = new Map<string, string>()
  const peerRows = async (): Promise<PeerTarget[]> => {
    const rows = mergePeers(await store.list('device'), deps.extraPeers?.() ?? [], host.self().id, store.deletedIds?.('device'))
    for (const row of rows) names.set(row.id, row.name)
    return rows
  }
  const selfInbox = join(transferRoot, 'received')
  const link = makeTransferLink({
    host,
    callConnected: (target, tool, args) => tools.callEphemeral(target, tool, args as JsonObject),
    // This node is a device too: the same two functions the tools below it run.
    callSelf: async (tool, args) => (tool === 'receive_file' ? runReceiveFile(selfInbox, args) : tool === 'file_receive' ? JSON.parse(await runFileReceive(selfInbox, args)) : runServeFile(args)),
    peers: async () => (await peerRows()).filter((row) => row.id !== host.self().id && row.urls.length > 0).map((row) => ({ id: row.id, urls: row.urls, fp: row.fp })),
    pass: deps.pass,
    selfId: () => host.self().id,
    nameOf: (id) => names.get(id) ?? null,
    // What the device says it offers, so a device older than 0.2.184 is known before a chunk is tried on it.
    tools: (id) => {
      const facts = host.factsOf(id)
      if (facts?.tools === undefined) return null
      return facts.tools.map((item) => item.name)
    },
    versionOf: (id) => host.factsOf(id)?.appVersion ?? null,
    nodesReachable: () => replicator.status().some((entry) => entry.ok) || (deps.lent?.servingTo() ?? null) !== null,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  registerTransferLink({
    host,
    callConnected: (target, tool, args) => tools.callEphemeral(target, tool, args as JsonObject),
    callSelf: async (tool, args) => {
      // This node's share switches apply here as they do to a tool command.
      if (deps.lent !== undefined && !deps.lent.catalogue().some((item) => item.name === tool)) throw new Error('File sharing is switched off on that device.')
      return tool === 'receive_file' ? runReceiveFile(selfInbox, args) : tool === 'file_receive' ? JSON.parse(await runFileReceive(selfInbox, args)) : runServeFile(args)
    },
    peers: async () => (await peerRows()).filter((row) => row.id !== host.self().id && row.urls.length > 0).map((row) => ({ id: row.id, urls: row.urls, fp: row.fp })),
    pass: deps.pass,
    selfId: () => host.self().id,
    nameOf: (id) => names.get(id) ?? null,
    // What the device says it offers, so a device older than 0.2.184 is known before a chunk is tried on it.
    tools: (id) => {
      const facts = host.factsOf(id)
      if (facts?.tools === undefined) return null
      return facts.tools.map((item) => item.name)
    },
    versionOf: (id) => host.factsOf(id)?.appVersion ?? null,
    nodesReachable: () => replicator.status().some((entry) => entry.ok) || (deps.lent?.servingTo() ?? null) !== null,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  engine = new TransferEngine({
    directory: join(transferRoot, 'v1'),
    selfId: () => host.self().id,
    link: () => (deps.pass() === null || deps.pass() === '' ? null : link),
    // Both ends hear the progress: the device the file is going to (or coming from) gets a file.progress event,
    // and the app shows it too.
    onProgress: (record) => {
      const other = record.direction === 'push' ? record.to : record.from
      host.emit(other, 'file.progress', { id: record.id, direction: record.direction, name: record.name, bytes: record.bytes, size: record.size, status: record.status, reason: record.reason })
    },
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  const transfers = engine
  let transferTimer: ReturnType<typeof setInterval> | null = null
  const startTransfers = (): void => {
    if (transferTimer !== null) return
    const run = (): void => { void transfers.tick().catch(() => undefined) }
    run()
    transferTimer = setInterval(run, 2000)
    transferTimer.unref?.()
  }
  const stopTransfers = (): void => {
    if (transferTimer !== null) clearInterval(transferTimer)
    transferTimer = null
  }
  startTransfers()

  const runner = new DeviceToolRunner({
    store,
    selfId: () => host.self().id,
    tools: local,
    ...(deps.shareGroups === undefined ? {} : { shareGroups: deps.shareGroups }),
    ...(deps.context === undefined ? {} : { context: deps.context }),
    ...(deps.lent === undefined ? {} : { lent: deps.lent.run, servingTo: deps.lent.servingTo }),
  })
  runner.start()

  deps.leases?.setFailover({
    health: probeHealth,
    brains: () => rankedBrains(store),
    // Before resuming our own leases, catch up once, so a turn a peer took while we were down is seen as theirs.
    ready: () => withTimeout(replicator.syncOnce(), 10_000),
    catchUp: () => replicator.syncOnce(),
  })
  deps.leases?.watch()

  return {
    replicator,
    keeper,
    transfers,
    startTransfers,
    stopTransfers,
    commands,
    tools,
    isConnected: (id) => host.isConnected(id),
    selfId: () => host.self().id,
    selfOrigin: () => originFromFacts(host.self().id, host.self().facts),
    originLine: async (chat) => originLine(await latestOrigin(store, chat), host.self().id),
    joinFrom: async (url, fp) => {
      const pass = deps.pass()
      if (pass === null) return false
      return pullBundle(keeper, url, pass, pinnedFetch(fp, 15_000), true)
    },
    stop: () => {
      replicator.stop()
      stopTransfers()
      commands.stop()
      tools.stop()
      runner.stop()
      offBundle()
      keeper.dispose()
      deps.leases?.setFailover(null)
      // The links' kept connections (pinned-fetch.ts) go with them.
      closeKeptAgents()
    },
  }
}

/** GET /v1/health on the first address that answers, pinned to the device's certificate. */
export async function probeHealth(row: DeviceRow): Promise<{ up: boolean; ready: boolean }> {
  for (const url of row.urls) {
    try {
      const res = await pinnedFetch(row.fp, HEALTH_TIMEOUT_MS)(`${url.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
      if (!res.ok) continue
      const json = (await res.json()) as Record<string, unknown>
      return { up: true, ready: json['ready'] === true }
    } catch {
      // Try the next address.
    }
  }
  return { up: false, ready: false }
}

function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    void work.finally(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}
