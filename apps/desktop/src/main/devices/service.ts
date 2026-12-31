import { OutboundClaims, type Finish } from '../runtime/outbound-claims'
/**
 * Devices on this computer: the node identity, the server (switched on in Settings > Devices), pairing, the device
 * rows, the routes of protocol s5 that belong to the node itself, /v1/file and the web UI at /app/. Everything
 * else (replication, the bundle, device commands, turn leases) plugs in through `host()` (DevicesHost).
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'

import { compareDeviceOrder, hasTiedPriorities, type DeviceJoinResult, type DeviceRow, type DevicesStatus, type ListWhere, type PairingOfferInfo } from '@agent/core'

import { filterRows } from '../../shared/list-where'

import { DEVICES_CHANNELS, TRANSFER_CHANNELS, DEVICES_EVENTS } from '../../shared/devices-channels'
import { qrMatrix } from '../../shared/qr'
import { WslRelay, type WslRelayDeps } from './wsl-relay'
import { appClock } from '../clock/app-clock'
import { DevicesConfigFile, advertisedUrls, normaliseUrl, type DevicesConfig, type InterfaceMap, type JoinedPeer } from './config'
import { cleanRoles, platformOf } from './facts'
import { joinMesh, loadIdentity, type NodeIdentity } from './identity'
import { OverlayNet, setOverlayNet } from './net'
import { originFrom, setLocalOrigin } from './origin'
import { formatShortCode, handlePair, pairUri, parsePairUri, PairingOffers } from './pairing'
import { pinnedFetch } from './pinned-fetch'
import { isDiskFullError } from '@agent/core'
import { devicesState, probeHealth } from './sync'
import { AnswerOrder } from './answer-order'
import { SecretPassTable, hashPass, newPass, type SecretsLike } from './passes'
import { DEFAULT_SHARE, SHARE_GROUPS, type DeviceToolHost, type ShareGroup } from './device-tool-host'
import type { FirewallState, WindowsFirewall } from './firewall'
import { Uplink, type UplinkTarget } from './uplink'
import { callAllowed } from './rpc'
import { wireOf, type HandlerRegistry } from './registry'
import { startReplyWake, type ReplyWakeDeps } from './reply-wake'
import { DevicesServer, contentTypeFor } from './server'
import type { BrainRef, DeviceFacts, DeviceKind, DeviceRecord, DeviceRole, DevicesHost, DeviceTool, DeviceToolResult, RouteReply, RouteRequest } from './types'
import { appNow } from '../clock/app-clock'

const SEEN_EVERY_MS = 60_000
/** How stale the firewall reading may get before a status read looks again (netsh is slow and prints every rule). */
const FIREWALL_RECHECK_MS = 10 * 60_000
const COOKIE_DAYS = 400
/** How long a read of the network interfaces is reused (a new address shows within this). */
const INTERFACES_TTL_MS = 5_000

/** The bits of the Store this service uses (main/db.ts). */
export interface DeviceStoreLike {
  list(entity: 'device'): Promise<DeviceRow[]>
  /** Deletes a row (a tombstone that replicates). Without it a taken-out device's row stays, marked revoked. */
  remove?(entity: 'device', id: string): Promise<void>
  list(entity: 'chat_item'): Promise<Array<{ text: string; meta: string }>>
  /** The rows that match, by index (the real Store). */
  listWhere?(entity: 'chat_item', where: ListWhere): Promise<Array<{ text: string; meta: string }>>
  list(entity: 'project'): Promise<Array<{ path: string }>>
  get(entity: 'device', id: string): Promise<DeviceRow | null>
  upsert(entity: 'device', row: Partial<DeviceRow>): Promise<DeviceRow>
  onChange(listener: (change: { entity: string }) => void): () => void
  /** The newest change-log seq (db.ts logSeq). */
  logSeq?(): number
  linkedRoles?(id: string): DeviceRole[] | null | undefined
  batch?<T>(work: () => Promise<T>): Promise<T>
}

export interface IpcHandleLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export interface DevicesServiceDeps {
  /** `<userData>`; the node keeps its files in `<userData>/devices`. */
  userData: string
  store: DeviceStoreLike
  secrets: SecretsLike
  registry: HandlerRegistry
  appVersion: string
  /** This computer's name (Settings device name). */
  nodeName: () => string
  platform: string
  /** The node can run turns now (an AI account is set up). */
  ready: () => boolean
  availability?: () => string
  /** A turn is running. */
  busy: () => boolean
  /** The built renderer (out/renderer), served at /app/. */
  rendererDir: string
  /** Tells this computer's own windows (Settings > Devices) that something changed. */
  emitWindow: (channel: string, payload: unknown) => void
  log?: (message: string, detail?: Record<string, unknown>) => void
  now?: () => number
  /** What this node is (the headless node is a 'server' with no screen). Default: a desktop that opens links and files. */
  kind?: DeviceKind
  canOpenLinks?: boolean
  canReceiveFiles?: boolean
  /** Where the overlay network helper is (devices/net.ts findSidecar), or null when this build has none. */
  sidecar?: () => string | null
  /**
   * Roles of a device this node trusts before its row has arrived: the brain it paired with. A joining node that
   * cannot open connections out (a firewall, a userspace VPN) only ever hears from that brain, and the brain's first
   * replication push brings the rows; without this its pass is refused for want of the row it carries. A row, once
   * here, always wins (revoked stays revoked).
   */
  knownPeer?: (deviceId: string) => DeviceRole[] | null
  /** This node's own tools for other devices (protocol s11). Without it the node offers none. */
  deviceTools?: DeviceToolHost
  /** Windows Firewall check and the one-prompt "Allow connections" (Windows only). */
  firewall?: WindowsFirewall
  /** Device commands other than "tool" that reach this node over its link to the answering brain. */
  openUrl?: (url: string) => Promise<void>
  notify?: (title: string, body: string) => void
  /**
   * One round trip through the database's read queue (Store.probe), for GET /v1/health?deep=1: the question the
   * freeze supervisor asks. Absent: the deep check answers from the server alone.
   */
  deepCheck?: () => Promise<void>
  /** Tests: how long the deep check waits (DEEP_CHECK_MS). */
  deepCheckMs?: number
  /** Tests: how the WSL relay runs its commands and forwarders (devices/wsl-relay.ts). */
  wslRelay?: Pick<WslRelayDeps, 'run' | 'forward'>
  /** The person changed this node's extra addresses (the headless node keeps them in node.json too). */
  onExtraUrls?: (urls: string[]) => void
}

/** How often config.json is looked at for a change made outside the app (one stat while nothing changed). */
export const CONFIG_CHECK_MS = 5_000
/** How long the deep health check waits for the database before it says it is stuck. */
export const DEEP_CHECK_MS = 8_000

const SELF_PASS = 'devicesSelfPass'
/** headless/pair.ts PASS_SECRET: the pass a headless node got from `agent-node pair`. */
const PAIRED_PASS = 'devicePass'
/** How long one address of the node in a pairing link gets to answer /v1/health before the next is preferred. */
const JOIN_PROBE_MS = 3_000

export type { DeviceJoinResult }

function toRecord(row: DeviceRow): DeviceRecord {
  const { createdAt: _createdAt, ...rest } = row
  return rest
}

function sortDevices(rows: DeviceRow[]): DeviceRow[] {
  const brain = (row: DeviceRow): number => (row.roles.includes('brain') ? 0 : 1)
  return [...rows].sort((a, b) => brain(a) - brain(b) || compareDeviceOrder(a, b))
}

/** "3F2A 9C01 77DE 0B41": the start of the fingerprint as hex in groups, to compare by eye on both screens. */
export function fingerprintWords(fp: string): string {
  const hex = Buffer.from(fp, 'base64url').toString('hex').slice(0, 16).toUpperCase()
  return (hex.match(/.{1,4}/g) ?? []).join(' ')
}

/** True when `text` names exactly this path, not a longer one that only starts or ends with it. */
export function namesPath(text: string, path: string): boolean {
  if (path === '') return false
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const before = text.slice(Math.max(0, at - 2), at)
    const after = text.slice(at + path.length, at + path.length + 2)
    // In a row's JSON a new line reads as a backslash and a letter; "file://" also comes right before a path.
    const starts = /\\[nrt]$/.test(before) || before.endsWith('//') || !/[\p{L}\p{N}_.~/-]$/u.test(before)
    if (starts && !/^(?:[\p{L}\p{N}_~-]|\.[\p{L}\p{N}_])/u.test(after)) return true
  }
  return false
}

/** True when `child` is `parent` or inside it (both already real paths). */
export function isInside(child: string, parent: string): boolean {
  const a = process.platform === 'win32' ? child.toLowerCase() : child
  const b = process.platform === 'win32' ? parent.toLowerCase() : parent
  if (a === b) return true
  return a.startsWith(b.endsWith(sep) ? b : b + sep)
}

function real(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** Only a server node grants sends: an answer that is not the connected server's own is no answer at all. */
export function authorityValue(answer: unknown, target: string | null): unknown {
  const reply = typeof answer === 'object' && answer !== null ? answer as { role?: unknown; nodeId?: unknown; value?: unknown } : {}
  if (target === null || reply.role !== 'headless' || reply.nodeId !== target) throw new Error('Send held: authority unreachable')
  return reply.value
}

export class DevicesService {
  private outboundClaims: OutboundClaims | null = null
  private ident: NodeIdentity | null = null
  private srv: DevicesServer | null = null
  private readonly switchListeners = new Set<(on: boolean) => void>()
  private linksOf: (() => Array<{ peer: string; ok: boolean }>) | null = null
  private readonly config: DevicesConfigFile
  private readonly passes: SecretPassTable
  private readonly offers: PairingOffers
  private readonly uplink: Uplink
  private firewallState: FirewallState = 'unknown'
  private firewallAt = 0
  private firewallChecking = false
  private rows = new Map<string, DeviceRow>()
  private readonly seenAt = new Map<string, number>()
  private error = ''
  private readonly now: () => number
  private readonly dir: string
  private allowedCache = new Map<string, number>()
  private offStore: (() => void) | null = null
  private orderWrite: Promise<void> = Promise.resolve()
  private reloadGeneration = 0
  private repairedOrder = false
  private answerTimer: NodeJS.Timeout | null = null
  private readonly answerOrder: AnswerOrder
  private ipv6 = true
  /** The optional overlay network (protocol s10); does nothing until the person picks one. */
  readonly net: OverlayNet
  private netWrite: Promise<void> = Promise.resolve()
  /** Settings > Devices > reach this computer through WSL when Windows Tailscale is down (off by default). */
  readonly wslRelay: WslRelay
  private configTimer: NodeJS.Timeout | null = null
  /** The addresses last published in this node's row and hello: a change says hello again. */
  private publishedUrls = ''

  constructor(private readonly deps: DevicesServiceDeps) {
    this.now = deps.now ?? appNow
    this.answerOrder = new AnswerOrder({
      selfId: () => this.identity.nodeId,
      brains: () => this.list().filter(row => row.roles.includes('brain') && !row.revoked),
      health: async (brain) => {
        const row = this.rows.get(brain.id)
        if (row === undefined) return false
        const health = await probeHealth(this.reachOf(row))
        return health.up && health.ready
      },
      busy: () => this.deps.busy(),
      selfReady: () => this.deps.ready(),
      screens: () => (this.srv?.connectedIds() ?? []).filter(id => {
        const facts = this.srv?.factsOf(id)
        return facts?.kind === 'phone' || facts?.kind === 'tablet' || this.rows.get(id)?.roles.includes('screen') === true
      }),
      handback: (id) => {
        this.deps.log?.('Answer order: handing idle screen back', { device: id, why: this.answerOrder.line() })
        this.srv?.handbackScreen(id)
      },
    })
    this.dir = join(deps.userData, 'devices')
    this.config = new DevicesConfigFile(join(this.dir, 'config.json'))
    this.net = new OverlayNet({
      dir: this.dir,
      secrets: deps.secrets,
      binary: deps.sidecar ?? (() => null),
      nodeName: () => deps.nodeName(),
      log: deps.log,
      // New overlay addresses go into this node's own row, so paired devices learn them.
      onChange: () => {
        // Only while Devices is on: with it off this node has no identity or row yet, and must not make one.
        if (this.enabled) this.netWrite = this.netWrite.then(() => this.writeSelf()).catch(() => undefined)
        this.changed()
      },
    })
    this.wslRelay = new WslRelay({
      platform: deps.platform,
      ...(deps.log === undefined ? {} : { log: deps.log }),
      ...(deps.wslRelay ?? {}),
      // Its address goes in (or out of) this node's row; Settings shows its line.
      onChange: () => {
        if (this.enabled) this.netWrite = this.netWrite.then(() => this.writeSelf()).catch(() => undefined)
        this.changed()
      },
    })
    this.passes = new SecretPassTable(deps.secrets)
    this.offers = new PairingOffers(this.now)
    this.uplink = new Uplink({
      target: () => this.uplinkTarget(),
      pass: () => this.selfPass(),
      facts: () => this.selfFacts(),
      runTool: (command) => this.runTool(command),
      other: (command) => this.otherCommand(command),
      log: deps.log,
      onState: () => this.changed(),
    })
  }

  /**
   * Who this node is. Made the first time something needs it (Devices switched on, or a part that plugs in asks
   * for the host), so an app that never uses Devices writes nothing for it.
   */
  get identity(): NodeIdentity {
    if (this.ident === null) this.ident = loadIdentity(this.dir)
    return this.ident
  }

  private get server(): DevicesServer {
    if (this.srv === null) {
      this.srv = new DevicesServer({
        keyPem: this.identity.keyPem,
        certPem: this.identity.certPem,
        deviceForPass: (pass) => this.passes.deviceFor(pass),
        rolesOf: (id) => this.rolesOf(id),
        // Most callers want only the id (selfId on every turn, command and sync step): the facts read the network
        // interfaces and the tool list, so they are worked out only when asked for.
        self: () => {
          const facts = (): DeviceFacts => this.selfFacts()
          return {
            id: this.identity.nodeId,
            get facts(): DeviceFacts {
              return facts()
            },
          }
        },
        callRpc: (session, method, args) => {
          if ((method === 'chat.send' || method === 'chat.sendOnce') && !this.deps.ready()) {
            session.close(4011, 'this brain is not ready')
            return Promise.reject(new Error(this.deps.availability?.() || 'This device is not ready to answer.'))
          }
          const call = callAllowed(this.deps.registry, this.server.added(), {
            deviceId: session.deviceId,
            origin: () => session.origin(),
            get open() { return session.open },
            roles: this.rolesOf(session.deviceId),
            pairedKind: this.rows.get(session.deviceId)?.kind,
          }, method, args)
          // A write that failed because this node's disk is full (27 Nov 2026) is this node failing, not the message
          // being wrong: the caller is let go at once, so it tries the next brain in the order instead of this one
          // again, and never gets the same error message after message.
          return call.catch((error: unknown) => {
            if (isDiskFullError(error) && !this.deps.ready()) {
              // The reason goes back to the caller first (it is what the person is shown), then the link is let go, so
              // the phone tries the next brain in the order. Never message after message against the same full disk.
              const close = setTimeout(() => session.close(4011, 'this brain is not ready'), 100)
              close.unref?.()
            }
            throw error
          })
        },
        onConnections: () => this.changed(),
        onSeen: (id) => this.seen(id),
        onHello: (id, facts) => void this.hello(id, facts),
        log: this.deps.log,
      })
      this.mountRoutes()
      const srv = this.srv
      startReplyWake({
        store: this.deps.store as unknown as ReplyWakeDeps['store'],
        host: { emitToPhones: (name, payload) => srv.emitToPhones(name, payload), addRpc: (name, method) => srv.addRpc(name, method) },
      })
    }
    return this.srv
  }

  /** A paired device's roles: null when it is unknown or taken out (it then may do nothing). */
  private rolesOf(id: string): DeviceRole[] | null {
    const current = this.deps.store.linkedRoles?.(id)
    if (current !== undefined) return current
    const row = this.rows.get(id)
    // A brain this computer joined (join) is trusted until its row arrives, like a headless node's (knownPeer).
    if (row === undefined) return this.deps.knownPeer?.(id) ?? (this.config.get().peers.some((peer) => peer.id === id) ? ['brain', 'hands'] : null)
    const roles = cleanRoles(row.roles)
    return row.revoked || roles.length === 0 ? null : roles
  }

  private get enabled(): boolean {
    return this.config.get().enabled
  }

  /** For the parts that plug in (replication, bundle, device commands). Available whether or not it listens. */
  host(): DevicesHost {
    return this.server
  }

  /** The brain this node is serving its tools to right now, or null. */
  servingTo(): string | null {
    return this.uplink.target
  }

  /**
   * This node's own readiness changed in a way its devices must hear about now, not at their next probe: a full disk,
   * a main process in recovery (27 Nov 2026). The order is checked again at once, and every connected device is told.
   */
  stateChanged(): void {
    this.changed()
    const before = this.answerOrder.line()
    void this.answerOrder
      .tick()
      .then(() => {
        if (before !== this.answerOrder.line()) this.changed()
      })
      .catch(() => undefined)
  }

  handbackScreens(): void {
    for (const id of this.srv?.connectedIds() ?? []) {
      const facts = this.srv?.factsOf(id)
      if (facts?.kind === 'phone' || facts?.kind === 'tablet') this.srv?.handbackScreen(id)
    }
  }

  /** Checks the link to the answering brain now instead of at the next 15 s check. */
  uplinkNow(): Promise<void> {
    return this.uplink.tick()
  }

  passTable(): SecretPassTable {
    return this.passes
  }

  /** Whether Devices is switched on (the headless node always is). */
  isEnabled(): boolean {
    return this.enabled
  }

  /** This node's own pass (its hash is in the mesh's pass table), for its links to other nodes. */
  ownPass(): string {
    return this.selfPass()
  }

  /** The same pass replication uses: a joining node keeps the pass its pairing granted. */
  peerPass(): string {
    return this.deps.secrets.get(PAIRED_PASS) || this.selfPass()
  }

  /** Where status() reads this node's replication links (devices/attach.ts). */
  setLinks(read: () => Array<{ peer: string; ok: boolean }>): void {
    this.linksOf = read
  }

  /** A replication link went up or down: windows and linked devices read the status again. */
  linksChanged(): void {
    this.changed()
  }

  /**
   * This node woke or its network changed (devices/link-heal.ts): read the addresses it has now, write them to its own
   * row and say hello with them again, so the other devices stop trying the ones it had before. Nothing waits for a
   * restart, and the person does nothing.
   */
  async reAdvertise(): Promise<void> {
    if (!this.enabled) return
    await this.writeSelf()
    this.uplink.refresh()
    this.changed()
  }

  /** The built-in overlay helper, when this computer runs one: restart it if it is wedged. True when it did. */
  restartOverlayHelper(): boolean {
    return this.net.restartIfUnhealthy()
  }

  /** Hears Devices being switched on or off (devices/attach.ts starts and stops replication with it). */
  onSwitch(listener: (on: boolean) => void): () => void {
    this.switchListeners.add(listener)
    return () => this.switchListeners.delete(listener)
  }

  /** Reads the device rows, writes this node's own, and listens when Devices is on. */
  async start(): Promise<void> {
    await this.reloadRows()
    await this.repairOrder()
    this.offStore = this.deps.store.onChange((change) => {
      // A device row that changes as the app closes finds the database shut: that is not an error to report.
      if (change.entity === 'device')
        void this.reloadRows()
          .then(() => this.repairOrder())
          .then(() => {
            this.closeRemoved()
            this.applyRelay()
            return this.uplink.tick()
          })
          .catch(() => undefined)
    })
    if (this.configTimer === null) {
      this.configTimer = setInterval(() => void this.checkConfig().catch(() => undefined), CONFIG_CHECK_MS)
      this.configTimer.unref?.()
    }
    if (this.enabled) {
      await this.switchOn()
      for (const listener of this.switchListeners) listener(true)
    }
    setOverlayNet(this.net)
    this.applyNet()
  }

  async stop(): Promise<void> {
    if (this.answerTimer !== null) clearInterval(this.answerTimer)
    this.answerTimer = null
    if (this.configTimer !== null) clearInterval(this.configTimer)
    this.configTimer = null
    this.wslRelay.stop()
    this.offStore?.()
    this.offStore = null
    setOverlayNet(null)
    await this.net.stop()
    this.uplink.stop()
    await this.srv?.stop()
  }

  /** A main-process event (index.ts broadcast): passed on to connected devices that may hear it. */
  broadcast(channel: string, payload: unknown): void {
    this.srv?.broadcast(channel, payload)
  }

  /** Runs a tool command on this node (protocol s11); the brain-side router may call it for this node itself. */
  runTool(command: unknown): Promise<DeviceToolResult> {
    if (!this.enabled) return Promise.resolve({ ok: false, error: 'Devices is off on this computer.' })
    if (this.deps.deviceTools === undefined) return Promise.resolve({ ok: false, error: 'This device shares no tools.' })
    return this.deps.deviceTools.run(command)
  }

  /** What this node lends other devices now: the same list its hello carries, so its own row says the same. */
  lentTools(): DeviceTool[] {
    return this.enabled ? (this.deps.deviceTools?.catalogue() ?? []) : []
  }

  /** Commands other than tools being done now, by id: a second delivery shares the first one's answer. */
  private readonly doing = new Map<string, Promise<{ ok: boolean; note: string }>>()

  /** Opening a link or showing a notification, once per command id, also across a restart (ran-commands.ts). */
  private otherCommand(command: Record<string, unknown>): Promise<{ ok: boolean; note: string }> {
    const id = String(command['id'] ?? '')
    const kept = this.deps.deviceTools?.kept
    if (kept === undefined || id === '') return this.doOther(command)
    const now = this.doing.get(id)
    if (now !== undefined) return now
    const answer = (async () => {
      const kind = String(command['kind'] ?? 'the command')
      const before = kept.claim(id, kind)
      if (before !== null) return { ok: before.ok, note: before.text }
      try {
        const done = await this.doOther(command)
        kept.finish(id, kind, done.ok)
        return done
      } catch (error) {
        kept.finish(id, kind, false)
        throw error
      }
    })().finally(() => this.doing.delete(id))
    this.doing.set(id, answer)
    return answer
  }

  private async doOther(command: Record<string, unknown>): Promise<{ ok: boolean; note: string }> {
    const kind = command['kind']
    const url = command['url']
    if (kind === 'open_url' && typeof url === 'string' && /^https?:\/\//i.test(url) && this.deps.openUrl !== undefined) {
      await this.deps.openUrl(url)
      return { ok: true, note: 'Opened' }
    }
    if (kind === 'notify' && this.deps.notify !== undefined) {
      const title = typeof command['title'] === 'string' ? command['title'].slice(0, 120) : 'Your agent'
      const body = typeof command['body'] === 'string' ? command['body'].slice(0, 500) : ''
      this.deps.notify(title, body)
      return { ok: true, note: 'Shown' }
    }
    return { ok: false, note: 'This device does not do that.' }
  }

  private async switchOn(): Promise<void> {
    await this.listen()
    this.selfPass()
    await this.writeSelf()
    this.uplink.start()
    this.applyRelay()
    if (this.answerTimer === null) {
      const check = (): void => {
        if (!this.enabled) return
        const before = this.answerOrder.line()
        void this.answerOrder.tick().then(() => { if (before !== this.answerOrder.line()) this.changed() }).catch(() => undefined)
      }
      check()
      this.answerTimer = setInterval(check, 15_000)
      this.answerTimer.unref?.()
    }
    void this.checkFirewall(true)
  }

  /** This node's own pass, for its link to another brain; its hash sits in the mesh's pass table like any device's. */
  private selfPass(): string {
    let pass = this.deps.secrets.get(SELF_PASS)
    if (pass === null || pass === '') {
      pass = newPass()
      this.deps.secrets.set(SELF_PASS, pass)
    }
    const hash = hashPass(pass)
    if (this.passes.all()[this.identity.nodeId] !== hash) this.passes.set(this.identity.nodeId, hash)
    return pass
  }

  /** The brain this node serves its tools to: the first brain in the order, when that is not this node. */
  private uplinkTarget(): UplinkTarget | null {
    if (!this.enabled) return null
    const first = this.list().find((row) => row.roles.includes('brain') && !row.revoked)
    if (first === undefined || first.id === this.identity.nodeId || first.fp === '' || first.urls.length === 0) return null
    return { id: first.id, urls: this.reachOf(first).urls, fp: first.fp }
  }

  /** The person's switches for which of this node's tools other devices may use. */
  shareGroups(): Record<ShareGroup, boolean> {
    return { ...DEFAULT_SHARE, ...this.config.get().shareGroups }
  }

  async setShareGroup(group: string, on: boolean): Promise<DevicesStatus> {
    const found = SHARE_GROUPS.find((g) => g === group)
    if (found === undefined) throw new Error('Unknown group')
    this.config.save({ shareGroups: { ...this.shareGroups(), [found]: on } })
    if (this.enabled) await this.writeSelf()
    this.uplink.refresh()
    this.changed()
    return this.status()
  }

  /**
   * Re-reads Windows Firewall (it runs netsh, slow and large): on switching on, after Allow connections, and from a
   * status read at most every 10 minutes. Was every 30 s from any status read, which ran netsh about once a minute
   * all day (28 Oct 2026).
   */
  private async checkFirewall(force = false): Promise<void> {
    const firewall = this.deps.firewall
    if (firewall === undefined || !firewall.needed || !this.enabled) return
    if (this.firewallChecking && !force) return
    if (!force && this.now() - this.firewallAt < FIREWALL_RECHECK_MS) return
    this.firewallChecking = true
    try {
      await this.readFirewall()
    } finally {
      this.firewallChecking = false
    }
  }

  private async readFirewall(): Promise<void> {
    const firewall = this.deps.firewall
    if (firewall === undefined) return
    this.firewallAt = this.now()
    const state = await firewall.state(this.config.get().port)
    if (state !== this.firewallState) {
      this.firewallState = state
      this.changed()
    }
  }

  /** The one UAC prompt that lets other devices in, then a fresh look at the rules. */
  async allowFirewall(): Promise<DevicesStatus> {
    const firewall = this.deps.firewall
    if (firewall !== undefined && firewall.needed) {
      await firewall.allow(this.config.get().port)
      await this.checkFirewall(true)
    }
    return this.status()
  }

  /** A device said hello: keep its latest facts and tools on its row at once (others pick it by its tools). */
  private async hello(id: string, facts: DeviceFacts): Promise<void> {
    const row = this.rows.get(id)
    if (row === undefined || row.revoked) return
    this.seenAt.set(id, this.now())
    const { tools, ...rest } = facts
    await this.saveRow({ id, name: facts.name, urls: facts.urls, facts: rest, tools: tools ?? [], lastSeen: this.now() }).catch(() => undefined)
  }

  selfFacts(): DeviceFacts {
    return {
      name: this.deps.nodeName(),
      kind: this.deps.kind ?? 'desktop',
      platform: platformOf(this.deps.platform),
      appVersion: this.deps.appVersion,
      screen: { width: 0, height: 0 },
      canOpenLinks: this.deps.canOpenLinks ?? true,
      canReceiveFiles: this.deps.canReceiveFiles ?? true,
      fingerprint: this.identity.fp,
      urls: this.urls(),
      tools: this.deps.deviceTools?.catalogue() ?? [],
    }
  }

  // ---- Settings > Devices ----

  /** `viewer`: the device asking (a wire caller), else this node. */
  status(viewer?: string): DevicesStatus {
    const config = this.config.get()
    // Devices never switched on: no identity is made just to show Settings.
    const id = config.enabled || this.ident !== null ? this.identity : null
    const running = this.srv?.running ?? false
    if (config.enabled) void this.checkFirewall()
    return {
      enabled: config.enabled,
      running,
      port: running ? (this.srv?.port() ?? config.port) : config.port,
      urls: id === null ? [] : this.urls(),
      extraUrls: config.extraUrls,
      nodeId: id?.nodeId ?? '',
      viewer: viewer ?? id?.nodeId ?? '',
      nodeName: this.deps.nodeName(),
      fp: id?.fp ?? '',
      fpWords: id === null ? '' : fingerprintWords(id.fp),
      connected: this.srv?.connectedIds() ?? [],
      linked: config.enabled ? (this.linksOf?.() ?? []).filter((link) => link.ok).map((link) => link.peer) : [],
      error: this.error,
      network: this.net.status(),
      shareGroups: this.shareGroups(),
      firewall: this.deps.firewall?.needed === true && config.enabled ? this.firewallState : 'not-needed',
      servingTo: this.uplink.target ?? '',
      ...(this.wslRelay.available || config.wslRelay === true ? { wslRelay: this.wslRelay.status() } : {}),
      clock: clockStatus(),
      answering: config.enabled ? `${[this.answerOrder.line(), this.deps.availability?.()].filter(Boolean).join(' ')}${hasTiedPriorities(this.list().filter(row => row.roles.includes('brain') && !row.revoked)) ? ' Order has tied positions; using pairing order, then device id.' : ''}` : 'Devices is off.',
    }
  }

  async setEnabled(on: boolean): Promise<DevicesStatus> {
    this.config.save({ enabled: on })
    if (on) await this.switchOn()
    else {
      this.offers.cancel()
      this.uplink.stop()
      await this.srv?.stop()
      this.error = ''
      setLocalOrigin(null)
      this.applyRelay()
    }
    this.applyNet()
    for (const listener of this.switchListeners) listener(on)
    this.changed()
    return this.status()
  }

  async setExtraUrls(urls: string[]): Promise<DevicesStatus> {
    const port = this.config.get().port
    const clean = urls.map((url) => normaliseUrl(url, port)).filter((url): url is string => url !== null)
    this.config.save({ extraUrls: clean })
    this.deps.onExtraUrls?.(clean)
    if (this.enabled) await this.writeSelf()
    this.changed()
    return this.status()
  }

  private deepRun: Promise<'ok' | 'stuck'> | null = null
  /** When the last deep check finished (monotonic); never at first, so the first check always reads. */
  private deepAt = Number.NEGATIVE_INFINITY
  private deepLast: 'ok' | 'stuck' = 'ok'

  /** One database round trip at a time, shared by every asker; an answer from the last 2 s is reused. */
  private deepHealth(): Promise<'ok' | 'stuck'> {
    const check = this.deps.deepCheck
    if (check === undefined) return Promise.resolve('ok')
    if (this.deepRun !== null) return this.deepRun
    if (performance.now() - this.deepAt < 2_000) return Promise.resolve(this.deepLast)
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<'stuck'>((resolve) => {
      timer = setTimeout(() => resolve('stuck'), this.deps.deepCheckMs ?? DEEP_CHECK_MS)
      timer.unref?.()
    })
    this.deepRun = Promise.race([check().then(() => 'ok' as const, () => 'stuck' as const), deadline]).then((result) => {
      if (timer !== undefined) clearTimeout(timer)
      this.deepRun = null
      this.deepAt = performance.now()
      this.deepLast = result
      return result
    })
    return this.deepRun
  }

  /** Where the freeze supervisor asks its question: this server on this computer, or null while it does not listen. */
  probeTarget(): { host: string; port: number } | null {
    if (this.srv?.running !== true) return null
    const listen = this.config.get().listen
    const host = listen === '0.0.0.0' || listen === '::' || listen === '' ? '127.0.0.1' : listen
    return { host, port: this.srv.port() }
  }

  /** Settings > Devices: reach this computer through WSL while Tailscale on Windows is down. */
  async setWslRelay(on: boolean): Promise<DevicesStatus> {
    this.config.save({ wslRelay: on })
    this.applyRelay()
    this.changed()
    return this.status()
  }

  /**
   * config.json changed outside the app (a hand edit, another program): take it now, not at the next start. Its
   * addresses go into this node's row and hello at once, so the other devices learn them (26 Nov 2026).
   */
  async checkConfig(): Promise<boolean> {
    if (!this.config.reload()) return false
    this.deps.log?.('Devices settings changed on disk; taken now')
    if (this.enabled) await this.writeSelf()
    this.applyRelay()
    this.uplink.refresh()
    this.changed()
    return true
  }

  /** The paired brains and hands with addresses: the devices the WSL relay may have to reach. */
  private relayTargets(): Array<{ id: string; name: string; urls: string[] }> {
    const self = this.ident?.nodeId ?? ''
    return this.list()
      .filter((row) => row.id !== self && !row.revoked && row.urls.length > 0 && (row.roles.includes('brain') || row.roles.includes('hands')))
      .map((row) => ({ id: row.id, name: row.name, urls: row.urls }))
  }

  private applyRelay(): void {
    const config = this.config.get()
    const port = this.srv?.running === true ? this.srv.port() : config.port
    this.wslRelay.apply(config.enabled && config.wslRelay === true, port, this.relayTargets())
  }

  /**
   * This computer's own extra ways to a paired device (the WSL relay), after the device's own addresses: given to
   * replication as extra peers, never published.
   */
  relayPeers(): JoinedPeer[] {
    const out: JoinedPeer[] = []
    for (const row of this.list()) {
      const urls = this.wslRelay.peerUrls(row.id)
      if (urls.length > 0 && row.fp !== '') out.push({ id: row.id, name: row.name, urls, fp: row.fp })
    }
    return out
  }

  /** A device's addresses as this computer tries them: its own, then the relay's. */
  private reachOf<T extends { id: string; urls: string[] }>(row: T): T {
    const extra = this.wslRelay.peerUrls(row.id).filter((url) => !row.urls.includes(url))
    return extra.length === 0 ? row : { ...row, urls: [...row.urls, ...extra] }
  }

  /** Changes port or listen address (tests and the headless node); restarts the server when it runs. */
  async configure(patch: Partial<DevicesConfig>): Promise<DevicesStatus> {
    this.config.save(patch)
    if (this.srv?.running === true) {
      await this.srv.stop()
      await this.listen()
    }
    this.applyNet()
    return this.status()
  }

  /** Settings > Devices > Network (protocol s10). The key goes to the secrets module only. */
  async setNetwork(raw: unknown): Promise<DevicesStatus> {
    const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const mode = value['mode'] === 'tailscale' || value['mode'] === 'headscale' ? value['mode'] : 'none'
    const key = value['authKey']
    this.net.save({
      network: mode,
      controlUrl: typeof value['controlUrl'] === 'string' ? value['controlUrl'] : undefined,
      authKey: key === null ? null : typeof key === 'string' ? key : undefined,
    })
    this.applyNet()
    if (this.enabled) await this.writeSelf()
    this.changed()
    return this.status()
  }

  offer(): PairingOfferInfo {
    const offer = this.offers.create()
    const urls = this.urls()
    const uri = pairUri({
      meshId: this.identity.meshId,
      nodeId: this.identity.nodeId,
      name: this.deps.nodeName(),
      urls,
      fp: this.identity.fp,
      secret: offer.secret,
    })
    this.changed()
    return { uri, shortCode: formatShortCode(offer.shortCode), expiresAt: offer.expiresAt, urls, qr: qrMatrix(uri) }
  }

  cancelOffer(): void {
    this.offers.cancel()
  }

  list(): DeviceRow[] {
    return sortDevices([...this.rows.values()])
  }

  async setRoles(id: string, raw: unknown): Promise<void> {
    const row = this.rows.get(id)
    if (row === undefined || row.revoked) throw new Error('That device is not paired.')
    if (id === this.identity.nodeId) throw new Error('This computer always answers and acts as itself.')
    const roles = cleanRoles(raw)
    if (roles.length === 0) throw new Error('A device needs at least one role.')
    const becameBrain = roles.includes('brain') && !row.roles.includes('brain')
    const priority = becameBrain ? this.nextPriorityNow() : row.priority
    await this.saveRow({ id, roles, ...(becameBrain ? { priority } : {}) })
    await this.editOrder(() => undefined)
  }

  /** Serialize order edits and write the entire ranking, even when the moved row already has that number. */
  private editOrder(edit: (brains: DeviceRow[]) => void): Promise<void> {
    const work = this.orderWrite.then(async () => {
      await this.reloadRows()
      const brains = this.list().filter(row => row.roles.includes('brain') && !row.revoked)
      edit(brains)
      // Write only order fields: a stale metadata writer must never put an old rank back.
      const write = async (): Promise<void> => {
        for (let priority = 0; priority < brains.length; priority++) {
          const row = brains[priority]
          if (row !== undefined) await this.saveRow({ id: row.id, priority })
        }
      }
      if (this.deps.store.batch !== undefined) await this.deps.store.batch(write)
      else await write()
      this.changed()
    })
    this.orderWrite = work.catch(() => undefined)
    return work
  }

  async setPosition(id: string, index: number): Promise<void> {
    return this.editOrder(brains => {
      const at = brains.findIndex(row => row.id === id)
      if (at < 0) throw new Error('Only devices that answer can be put in order.')
      const moved = brains.splice(at, 1)[0]
      if (moved !== undefined) brains.splice(Math.max(0, Math.min(brains.length, Math.floor(Number.isFinite(index) ? index : 0))), 0, moved)
    })
  }

  async move(id: string, direction: 'up' | 'down'): Promise<void> {
    return this.editOrder(brains => {
      const at = brains.findIndex(row => row.id === id)
      if (at < 0) throw new Error('Only devices that answer can be put in order.')
      const to = direction === 'up' ? at - 1 : at + 1
      if (to < 0 || to >= brains.length) return
      const moved = brains[at], other = brains[to]
      if (moved !== undefined && other !== undefined) { brains[at] = other; brains[to] = moved }
    })
  }

  private async repairOrder(): Promise<void> {
    if (this.repairedOrder || (this.config.get().orderRepairVersion ?? 0) >= 1) return
    const brains = this.list().filter(row => row.roles.includes('brain') && !row.revoked)
    if (!hasTiedPriorities(brains)) return
    // Mark before writing: store change listeners may call us again while the repair is queued.
    this.repairedOrder = true
    try {
      await this.editOrder(() => undefined)
      this.config.save({ orderRepairVersion: 1 })
      this.deps.log?.('Answer order: repaired tied priorities', { devices: brains.map(row => row.id) })
    } catch (error) { this.repairedOrder = false; throw error }
  }

  async revoke(id: string): Promise<void> {
    if (id === this.identity.nodeId) throw new Error('This computer cannot take itself out.')
    const row = this.rows.get(id)
    if (row === undefined) throw new Error('That device is not paired.')
    this.passes.remove(id)
    this.dropPeer(id)
    await this.saveRow({ id, revoked: true })
    this.srv?.closeDevice(id)
    this.changed()
  }

  /**
   * Deletes a device's row for good, so lists stop showing it (a taken-out device leaves a revoked row behind). A
   * device still in is taken out first. The delete replicates, so every brain forgets it.
   */
  async forget(id: string): Promise<void> {
    if (id === this.identity.nodeId) throw new Error('This computer cannot take itself out.')
    const row = this.rows.get(id)
    if (row === undefined) throw new Error('That device is not paired.')
    if (!row.revoked) await this.revoke(id)
    this.dropPeer(id)
    if (this.deps.store.remove === undefined) return
    await this.deps.store.remove('device', id)
    this.rows.delete(id)
    this.changed()
  }

  /** Forgets every taken-out device's row; gives back the ids it cleared. */
  async clearRevoked(): Promise<string[]> {
    const gone = this.list().filter((row) => row.revoked && row.id !== this.identity.nodeId).map((row) => row.id)
    for (const id of gone) await this.forget(id)
    return gone
  }

  /** The brains this computer joined from their pairing links, until their rows arrive (attach.ts replicates with them). */
  joinedPeers(): JoinedPeer[] {
    return this.config.get().peers
  }

  private dropPeer(id: string): void {
    const peers = this.config.get().peers
    if (peers.some((peer) => peer.id === id)) this.config.save({ peers: peers.filter((peer) => peer.id !== id) })
  }

  /**
   * Joins the person's devices from a pairing link another node made (its Add a device, or `agent-node offer`): the
   * same POST /v1/pair a phone or a headless node sends, pinned to the certificate the link names. This computer keeps
   * its id and certificate, takes that node's mesh, trusts the brains it hands back until their rows arrive and
   * replicates with them from then on. `takeBundle`: also take that node's settings, accounts and keys now (a fresh
   * install joining); without it the newer side wins, as on every later change.
   */
  async join(link: string, options: { takeBundle?: boolean } = {}): Promise<DeviceJoinResult> {
    const parts = parsePairUri(link.trim())
    if (parts === null) throw new Error('That is not a pairing link. It starts with agent://pair?v=1')
    if (parts.urls.length === 0) throw new Error('The pairing link has no address to reach the other device.')
    if (!this.enabled) await this.setEnabled(true)
    if (parts.nodeId === this.identity.nodeId) throw new Error('That link was made on this computer. Use it on the other device instead.')
    const body = JSON.stringify({ code: parts.secret, device: this.selfFacts(), wantRoles: ['brain', 'hands'], nodeId: this.identity.nodeId })
    const failures: string[] = []
    for (const url of await this.reachableFirst(parts.urls, parts.fp)) {
      const base = url.replace(/\/+$/, '')
      let status = 0
      let json: unknown = null
      try {
        const res = await pinnedFetch(parts.fp, 20_000)(`${base}/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
        status = res.status
        json = await res.json().catch(() => null)
      } catch (error) {
        failures.push(`${base}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const answer = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
      if (status !== 200) {
        const why = typeof answer['error'] === 'string' ? answer['error'] : 'no reason given'
        throw new Error(`The other device said no (${status}): ${why}`)
      }
      const pass = typeof answer['pass'] === 'string' ? answer['pass'] : ''
      if (pass === '') throw new Error('The other device did not hand back a pass.')
      const node = (typeof answer['node'] === 'object' && answer['node'] !== null ? answer['node'] : {}) as Record<string, unknown>
      const nodeId = typeof node['id'] === 'string' && node['id'] !== '' ? node['id'] : parts.nodeId
      const nodeName = typeof node['name'] === 'string' && node['name'] !== '' ? node['name'] : parts.name
      const meshId = typeof answer['meshId'] === 'string' && answer['meshId'] !== '' ? answer['meshId'] : parts.meshId
      // The pass that node gave us is this computer's own pass in the mesh from now on (selfPass): every link to a
      // brain signs in with it, and its hash replaces the old one in the pass table that replicates.
      this.deps.secrets.set(SELF_PASS, pass)
      // A headless node keeps the pass from `agent-node pair` under its own name too (headless/pair.ts PASS_SECRET).
      if ((this.deps.secrets.get(PAIRED_PASS) ?? '') !== '') this.deps.secrets.set(PAIRED_PASS, pass)
      this.selfPass()
      if (meshId !== '' && meshId !== this.identity.meshId) this.ident = joinMesh(this.dir, this.identity, meshId)
      const peers = new Map(this.config.get().peers.map((peer) => [peer.id, peer]))
      const listed = Array.isArray(answer['brains']) ? (answer['brains'] as unknown[]) : []
      for (const raw of listed) {
        if (typeof raw !== 'object' || raw === null) continue
        const b = raw as Record<string, unknown>
        const id = typeof b['id'] === 'string' ? b['id'] : ''
        const fp = typeof b['fp'] === 'string' ? b['fp'] : ''
        const urls = Array.isArray(b['urls']) ? b['urls'].filter((u): u is string => typeof u === 'string') : []
        if (id === '' || id === this.identity.nodeId || fp === '') continue
        peers.set(id, { id, name: typeof b['name'] === 'string' ? b['name'] : '', urls, fp })
      }
      // The node we paired with, at the address that answered first.
      const known = peers.get(nodeId)
      peers.set(nodeId, { id: nodeId, name: nodeName, fp: parts.fp, urls: [base, ...(known?.urls ?? parts.urls).filter((u) => u.replace(/\/+$/, '') !== base)] })
      this.config.save({ peers: [...peers.values()] })
      await this.writeSelf()
      this.uplink.refresh()
      this.changed()
      this.deps.log?.('Joined devices from a pairing link', { node: nodeId })
      let tookBundle = false
      if (options.takeBundle === true) tookBundle = (await devicesState.sync?.joinFrom(base, parts.fp).catch(() => false)) ?? false
      return {
        node: { id: nodeId, name: nodeName },
        url: base,
        deviceId: typeof answer['deviceId'] === 'string' ? answer['deviceId'] : this.identity.nodeId,
        meshId: this.identity.meshId,
        brains: [...peers.values()].map((peer) => ({ id: peer.id, name: peer.name })),
        tookBundle,
      }
    }
    throw new Error(`Could not reach the other device. ${failures.join('; ')}`)
  }

  /** The link's addresses, those that answer /v1/health (pinned, all at once) first. */
  private async reachableFirst(urls: string[], fp: string): Promise<string[]> {
    const answers = await Promise.all(
      urls.map(async (url) => {
        try {
          const res = await pinnedFetch(fp, JOIN_PROBE_MS)(`${url.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(JOIN_PROBE_MS) })
          return res.status === 200
        } catch {
          return false
        }
      }),
    )
    return [...urls.filter((_, i) => answers[i] === true), ...urls.filter((_, i) => answers[i] !== true)]
  }

  registerIpc(ipc: IpcHandleLike): void {
    const id = (raw: unknown): string => {
      if (typeof raw !== 'string' || raw === '' || raw.length > 100) throw new Error('Invalid device id')
      return raw
    }
    ipc.handle(DEVICES_CHANNELS.status, async (event) => this.status(wireOf(event)?.deviceId))
    ipc.handle(DEVICES_CHANNELS.setEnabled, async (_event, on) => this.setEnabled(on === true))
    ipc.handle(DEVICES_CHANNELS.setWslRelay, async (_event, on) => this.setWslRelay(on === true))
    ipc.handle(DEVICES_CHANNELS.setExtraUrls, async (_event, raw) =>
      this.setExtraUrls(Array.isArray(raw) ? raw.filter((u): u is string => typeof u === 'string').slice(0, 12) : []),
    )
    ipc.handle(DEVICES_CHANNELS.setNetwork, async (_event, raw) => this.setNetwork(raw))
    ipc.handle(DEVICES_CHANNELS.offer, async () => {
      if (this.srv?.running !== true) throw new Error('Switch on "Let my other devices connect" first.')
      return this.offer()
    })
    ipc.handle(DEVICES_CHANNELS.cancelOffer, async () => this.cancelOffer())
    ipc.handle(DEVICES_CHANNELS.list, async () => this.list())
    ipc.handle(DEVICES_CHANNELS.setRoles, async (_event, raw, roles) => this.setRoles(id(raw), roles))
    ipc.handle(DEVICES_CHANNELS.move, async (_event, raw, direction) => this.move(id(raw), direction === 'up' ? 'up' : 'down'))
    ipc.handle(DEVICES_CHANNELS.revoke, async (_event, raw) => this.revoke(id(raw)))
    ipc.handle(DEVICES_CHANNELS.forget, async (_event, raw) => this.forget(id(raw)))
    ipc.handle(DEVICES_CHANNELS.join, async (_event, link, takeBundle) => {
      if (typeof link !== 'string' || link.length > 4000) throw new Error('Paste the pairing link (agent://pair?...).')
      return this.join(link, { takeBundle: takeBundle === true })
    })
    ipc.handle(DEVICES_CHANNELS.setShareGroup, async (_event, group, on) => this.setShareGroup(String(group), on === true))
    ipc.handle(DEVICES_CHANNELS.allowFirewall, async () => this.allowFirewall())
    // One file transfer from the command line: the same engine, the same frames, the same records.
    const engine = (): NonNullable<typeof devicesState.sync>['transfers'] => {
      const sync = devicesState.sync
      if (sync === null) throw new Error('Devices is off: switch it on before moving a file.')
      return sync.transfers
    }
    const device = async (raw: unknown): Promise<{ id: string; name: string }> => {
      const wanted = typeof raw === 'string' ? raw.trim() : ''
      if (wanted === '') throw new Error('Say which device: its name or id (agent-node devices lists them).')
      const rows = await this.list()
      const found = rows.find((row) => row.id === wanted) ?? rows.find((row) => row.name.toLowerCase() === wanted.toLowerCase())
        ?? rows.find((row) => row.name.toLowerCase().includes(wanted.toLowerCase()))
      if (found === undefined) throw new Error(`No device called ${wanted}. agent-node devices lists them.`)
      return { id: found.id, name: found.name }
    }
    ipc.handle(TRANSFER_CHANNELS.send, async (_event, raw) => {
      const input = (raw ?? {}) as Record<string, unknown>
      const path = typeof input['path'] === 'string' ? input['path'] : ''
      if (path === '') throw new Error('Say which file: --path /full/path')
      const target = await device(input['to'])
      return engine().push(path, target.id, typeof input['name'] === 'string' ? input['name'] : '')
    })
    ipc.handle(TRANSFER_CHANNELS.pull, async (_event, raw) => {
      const input = (raw ?? {}) as Record<string, unknown>
      const path = typeof input['path'] === 'string' ? input['path'] : ''
      if (path === '') throw new Error('Say which file on the other device: --path Download/photo.jpg')
      const from = await device(input['from'])
      return engine().pull(from.id, path, typeof input['save'] === 'string' ? input['save'] : '', typeof input['name'] === 'string' ? input['name'] : '')
    })
    ipc.handle(TRANSFER_CHANNELS.status, async (_event, raw) => {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (id === '') throw new Error('Which transfer? Give its id (agent-node transfer list).')
      return engine().get(id)
    })
    ipc.handle(TRANSFER_CHANNELS.list, async () => engine().list())
  }

  // ---- inside ----

  /** What this node advertises right now (no IPv6 addresses when it could only listen on IPv4). */
  private urls(): string[] {
    const port = this.srv?.running === true ? this.srv.port() : this.config.get().port
    // The overlay addresses go first while the overlay is up: they reach this node from anywhere, where interface
    // addresses only work on the same network (devices try urls in order, with a parallel probe).
    const out = this.net.urls(port)
    for (const url of advertisedUrls(this.config.get(), this.interfaces(), this.ipv6)) if (!out.includes(url)) out.push(url)
    // The WSL relay last: a direct address that works is always tried before it.
    const relay = this.wslRelay.inboundUrl()
    if (relay !== '' && !out.includes(relay)) out.push(relay)
    return out
  }

  private ifaces: { at: number; map: InterfaceMap } | null = null

  /** The network interfaces, read at most every few seconds: reading them is slow on Windows and urls() is hot. */
  private interfaces(): InterfaceMap {
    const now = Date.now()
    if (this.ifaces === null || now - this.ifaces.at > INTERFACES_TTL_MS) this.ifaces = { at: now, map: networkInterfaces() }
    return this.ifaces.map
  }

  /** The overlay follows the server: it forwards to the server's port while that listens. */
  private applyNet(): void {
    this.net.apply(this.srv?.running === true ? this.srv.port() : null)
  }

  private async listen(): Promise<void> {
    const config = this.config.get()
    try {
      // "Every address" means IPv6 too: '::' takes both on a dual-stack system. Without IPv6, IPv4 only.
      if (config.listen === '0.0.0.0') {
        try {
          await this.server.start('::', config.port)
          this.ipv6 = true
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL' && code !== 'EINVAL') throw error
          await this.server.start('0.0.0.0', config.port)
          this.ipv6 = false
        }
      } else {
        await this.server.start(config.listen, config.port)
        this.ipv6 = config.listen.includes(':')
      }
      this.error = ''
      this.deps.log?.('Devices server listening', { port: this.server.port() })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      this.error =
        code === 'EADDRINUSE'
          ? `Port ${config.port} is already in use on this computer. Close what uses it, or choose another port.`
          : 'The devices server could not start on this computer.'
      this.deps.log?.('Devices server failed', { code: code ?? '', message: error instanceof Error ? error.message : '' })
    }
  }

  private changed(): void {
    this.deps.emitWindow(DEVICES_EVENTS.changed, null)
    this.srv?.emit(null, DEVICES_EVENTS.changed, null)
  }

  private async reloadRows(): Promise<void> {
    const generation = ++this.reloadGeneration
    const rows = await this.deps.store.list('device')
    if (generation !== this.reloadGeneration) return
    this.rows = new Map(rows.map((row) => [row.id, row]))
  }

  private async saveRow(record: Partial<DeviceRecord | DeviceRow> & { id: string }): Promise<void> {
    const saved = await this.deps.store.upsert('device', record)
    this.rows.set(saved.id, saved)
  }

  /** A removal made on another node arrives as a row change: end that device's open links here too. */
  private closeRemoved(): void {
    for (const id of this.srv?.connectedIds() ?? []) if (this.rolesOf(id) === null) this.srv?.closeDevice(id)
  }

  private nextPriorityNow(): number {
    let max = -1
    for (const row of this.rows.values()) if (row.roles.includes('brain') && !row.revoked) max = Math.max(max, row.priority)
    return max + 1
  }

  /** This node's own row: always a brain and hands; its place in the brain order is the person's. */
  private async writeSelf(): Promise<void> {
    const { tools, ...facts } = this.selfFacts()
    const existing = this.rows.get(this.identity.nodeId)
    const priority = existing?.priority ?? this.nextPriorityNow()
    const record: DeviceRecord = {
      id: this.identity.nodeId,
      name: facts.name,
      kind: facts.kind,
      platform: facts.platform,
      roles: ['brain', 'hands'],
      priority,
      urls: facts.urls,
      fp: this.identity.fp,
      facts,
      pairedAt: existing?.pairedAt ?? this.now(),
      lastSeen: this.now(),
      revoked: false,
      tools: tools ?? [],
    }
    const same = existing !== undefined && JSON.stringify(toRecord({ ...existing, lastSeen: 0 })) === JSON.stringify({ ...record, lastSeen: 0 })
    if (!same) {
      if (existing === undefined) await this.saveRow(record)
      else { const { priority: _priority, ...metadata } = record; await this.saveRow(metadata) }
    }
    setLocalOrigin(originFrom(this.identity.nodeId, facts))
    // The brain this node is linked to keeps the facts of its hello and writes them back on this row every minute:
    // say hello again with the new addresses, or the old ones would win there.
    const published = JSON.stringify(facts.urls)
    if (this.publishedUrls !== '' && published !== this.publishedUrls) this.uplink.refresh()
    this.publishedUrls = published
  }

  private seen(id: string): void {
    const at = this.now()
    if (at - (this.seenAt.get(id) ?? 0) < SEEN_EVERY_MS) return
    this.seenAt.set(id, at)
    const row = this.rows.get(id)
    if (row === undefined || row.revoked) return
    const facts = this.srv?.factsOf(id) ?? null
    let patch: Partial<DeviceRow> & { id: string } = { id, lastSeen: at }
    if (facts !== null) {
      const { tools: _tools, ...plain } = facts
      patch = { ...patch, facts: plain, name: facts.name, urls: facts.urls }
    }
    void this.saveRow(patch).catch(() => undefined)
  }

  private brains(): BrainRef[] {
    return this.list()
      .filter((row) => row.roles.includes('brain') && !row.revoked)
      .map((row) => ({ id: row.id, name: row.name, urls: row.urls, fp: row.fp, priority: row.priority, pairedAt: row.pairedAt }))
  }

  /** Whether a device may fetch this file (protocol s5: named in a chat, the attachments folder, a project folder). */
  async fileAllowed(raw: string): Promise<string | null> {
    if (raw === '' || raw.length > 4096 || raw.includes('\0') || !isAbsolute(raw)) return null
    const target = real(resolve(normalize(raw)))
    if (target === null || !statSync(target).isFile()) return null
    const cached = this.allowedCache.get(target)
    if (cached !== undefined && this.now() - cached < 10 * 60_000) return target
    const folders = [join(this.deps.userData, 'attachments'), join(this.deps.userData, 'voice-notes')]
    for (const project of await this.deps.store.list('project')) if (typeof project.path === 'string' && project.path.trim() !== '') folders.push(project.path)
    let ok = folders.some((folder) => {
      const root = real(folder)
      return root !== null && isInside(target, root)
    })
    if (!ok) {
      const forms = new Set([raw, target, JSON.stringify(raw).slice(1, -1), JSON.stringify(target).slice(1, -1)])
      // Matched inside the database (text in the row's JSON, meta one level deeper), never the whole chat table.
      const stored = new Set([...forms].flatMap((form) => [form, JSON.stringify(form).slice(1, -1)]))
      for (const form of stored) {
        if (ok || form === '') continue
        const where: ListWhere = { contains: form, limit: 200 }
        const store = this.deps.store
        const hits = store.listWhere !== undefined ? await store.listWhere('chat_item', where) : filterRows(await store.list('chat_item'), where)
        ok = hits.some((row) => [...forms].some((each) => namesPath(row.text, each) || namesPath(row.meta, each)))
      }
    }
    if (ok) this.allowedCache.set(target, this.now())
    return ok ? target : null
  }

  async outboundCall(method: 'outbound.claim' | 'outbound.report', args: unknown[], caller = this.identity.nodeId): Promise<unknown> {
    if ((this.deps.kind ?? 'desktop') !== 'server' && (caller !== this.identity.nodeId || await this.hasOtherBrain())) {
      if (caller !== this.identity.nodeId || this.uplink.target === null) throw new Error('Send held: authority unreachable')
      return authorityValue(await this.uplink.rpcCall(method, args, 5000), this.uplink.target)
    }
    const [key, outcome] = args
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid outbound claim')
    this.outboundClaims ??= new OutboundClaims(join(this.dir, 'outbound-claims.sqlite'))
    let value: unknown
    if (method === 'outbound.claim') value = this.outboundClaims.claim(key, caller)
    else {
      if (typeof outcome !== 'object' || outcome === null || !['sent', 'failed', 'unknown'].includes(String((outcome as {state?: unknown}).state))) throw new Error('Invalid outbound result')
      value = this.outboundClaims.finish(key, caller, outcome as Finish)
    }
    return caller === this.identity.nodeId ? value : { role: 'headless', nodeId: this.identity.nodeId, value }
  }

  /** Another brain could run the same turn: then only the server may grant a send. Alone, this node is the authority. */
  private async hasOtherBrain(): Promise<boolean> {
    const self = this.identity.nodeId
    if (this.config.get().peers.some((peer) => peer.id !== self)) return true
    // Read the stored rows, not the cache: a cache not loaded yet must never make a linked node look alone.
    const rows = await this.deps.store.list('device')
    return rows.some((row) => row.id !== self && !row.revoked && row.roles.includes('brain'))
  }

  private mountRoutes(): void {
    const host = this.server
    for (const method of ['outbound.claim', 'outbound.report'] as const) {
      host.addRpc(method, async (deviceId, args) => {
        if (!this.rolesOf(deviceId)?.includes('brain')) throw new Error('Not available')
        return this.outboundCall(method, args, deviceId)
      })
    }
    host.addRoute({
      method: 'GET',
      path: '/v1/health',
      auth: 'none',
      handle: async (req) => {
        // ?deep=1 (the freeze supervisor): also one read through the database's read queue, which every link needs.
        const deep = req.query.get('deep') === '1' ? await this.deepHealth() : undefined
        return {
          status: deep === 'stuck' ? 503 : 200,
          json: {
            id: this.identity.nodeId,
            name: this.deps.nodeName(),
            version: this.deps.appVersion,
            roles: ['brain', 'hands'],
            ready: this.deps.ready(),
            busy: this.deps.busy(),
            meshId: this.identity.meshId,
            ...(deep === undefined ? {} : { deep }),
          },
        }
      },
    })
    host.addRoute({
      method: 'POST',
      path: '/v1/pair',
      auth: 'none',
      handle: async (req) => {
        const answer = await handlePair(req.body, {
          offers: this.offers,
          passes: this.passes,
          meshId: this.identity.meshId,
          node: { id: this.identity.nodeId, name: this.deps.nodeName() },
          saveDevice: (row) => this.saveRow(row),
          brains: async () => this.brains(),
          nextPriority: async () => this.nextPriorityNow(),
          now: this.now,
        })
        if (answer.status === 200) {
          this.deps.log?.('Device paired')
          this.changed()
        }
        return answer
      },
    })
    host.addRoute({
      method: 'GET',
      path: '/v1/devices',
      auth: 'device',
      handle: async () => ({ status: 200, json: { devices: this.list(), answering: this.identity.nodeId, connected: this.server.connectedIds() } }),
    })
    host.addRoute({
      method: 'POST',
      path: '/v1/devices/:id/revoke',
      auth: 'brain',
      handle: async (req) => {
        const id = req.params['id'] ?? ''
        if (!this.rows.has(id)) return { status: 404, json: { error: 'That device is not paired.' } }
        if (id === this.identity.nodeId) return { status: 400, json: { error: 'A node cannot be taken out from itself.' } }
        await this.revoke(id)
        return { status: 200, json: { ok: true } }
      },
    })
    host.addRoute({
      method: 'GET',
      path: '/v1/file',
      auth: 'device',
      handle: async (req) => {
        const path = req.query.get('path') ?? ''
        const allowed = await this.fileAllowed(path)
        if (allowed === null) return { status: 404, json: { error: 'That file is not shared with your devices.' } }
        return { status: 200, file: allowed, contentType: contentTypeFor(allowed), headers: { 'Cache-Control': 'private, max-age=300' } }
      },
    })
    const toApp = async (): Promise<RouteReply> => ({ status: 302, text: '', headers: { Location: '/app/' } })
    host.addRoute({ method: 'GET', path: '/', auth: 'none', handle: toApp })
    host.addRoute({ method: 'GET', path: '/app', auth: 'none', handle: toApp })
    host.addRoute({ method: 'GET', path: '/app/*', auth: 'none', handle: (req) => this.serveApp(req) })
  }

  /** The web UI. A paired device's WebView carries the pass as a cookie; `?k=<pass>` sets that cookie once. */
  private async serveApp(req: RouteRequest): Promise<RouteReply> {
    const fromQuery = req.query.get('k') ?? ''
    if (fromQuery !== '') {
      const id = this.passes.deviceFor(fromQuery)
      const row = id === null ? undefined : this.rows.get(id)
      if (row === undefined || row.revoked) return this.signedOutPage(401)
      const cookie = `agent_pass=${fromQuery}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_DAYS * 86400}`
      return { status: 302, text: '', headers: { Location: '/app/', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } }
    }
    if (this.server.deviceFor(req.headers) === null) return this.signedOutPage(401)
    const rest = req.params['*'] ?? ''
    const root = resolve(this.deps.rendererDir)
    const file = resolve(root, rest === '' ? 'index.html' : rest)
    if (!isInside(file, root) || !existsSync(file) || !statSync(file).isFile()) {
      // A path inside the app the router owns (no file): the app itself.
      if (rest.includes('.')) return { status: 404, json: { error: 'Not found.' } }
      return this.indexPage()
    }
    if (file.endsWith('index.html')) return this.indexPage()
    return { status: 200, file, contentType: contentTypeFor(file), headers: { 'Cache-Control': 'private, max-age=86400' } }
  }

  private async indexPage(): Promise<RouteReply> {
    let html: string
    try {
      html = await readFile(join(this.deps.rendererDir, 'index.html'), 'utf8')
    } catch {
      return { status: 503, text: 'The app is not built on this computer.', contentType: 'text/plain; charset=utf-8' }
    }
    // The page knows it is the remote window: bridge/index.ts picks the remote bridge on this tag.
    const tagged = html.replace('<head>', '<head>\n    <meta name="agent-remote" content="1" />')
    return { status: 200, text: tagged, contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-cache' } }
  }

  private signedOutPage(status: number): RouteReply {
    const html =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Agent</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;' +
      'background:#f6f5f2;color:#1d1b18}main{max-width:360px;padding:24px}h1{font-size:20px;margin:0 0 8px}' +
      '@media (prefers-color-scheme:dark){body{background:#141312;color:#ecebe8}}</style></head><body><main>' +
      '<h1>This device is not linked yet</h1><p>Open Settings, then Devices, on the computer and choose Add a device. ' +
      'Then scan the code with the Agent app on this device.</p></main></body></html>'
    return { status, text: html, contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-store' } }
  }
}

let current: DevicesService | null = null

export function setDevicesService(service: DevicesService | null): void {
  current = service
}

/** The node server for the parts that plug in (workstream B): null before the app has started its services. */
export function getDevicesHost(): DevicesHost | null {
  return current?.host() ?? null
}

export function getDevicesService(): DevicesService | null {
  return current
}

export type { DeviceRole }

/** Settings > Devices: this device's clock against its peers (warn past two minutes). */
function clockStatus(): NonNullable<DevicesStatus['clock']> {
  const report = appClock.report()
  return { correctionMs: report.correctionMs, selfSynced: report.selfSynced, warn: report.warn, line: report.line }
}
