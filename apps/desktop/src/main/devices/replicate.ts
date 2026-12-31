import { compareDeviceOrder } from '@agent/core'
/**
 * Replication between nodes (docs/devices-protocol.md s7).
 *
 * Every node keeps a change log (db.ts change_log: each applied row change gets a local seq and the peer it came
 * from) and serves it with the same wire format as the sync service (packages/core/src/sync/client.ts):
 *   POST /v1/sync/push            { device, changes }  ->  { cursor }
 *   GET  /v1/sync/pull?since=&wait=                    ->  { changes, cursor, bundle }
 * (`cursor=` is accepted as another name for `since=`.)
 *
 * And it runs one link per other brain it can reach (not revoked, with addresses; a device that is only hands dials its
 * brains itself, and this node's pass is never shown to it): push what the
 * peer has not seen, pull what it has, cursors kept per peer. Changes are relayed (what B pulled from A is in B's
 * log and goes on to C), never handed back to the peer they came from, and applying is idempotent (HLC, last writer
 * wins), so A <-> B <-> C converges when A cannot reach C, with no echo storm. Whichever side can reach the other
 * does both directions, so a node behind a firewall still syncs.
 */
import { SyncClient, changeFromJson, changeToJson, type Change, type DeviceRow, type PeerTime, type RefusedChange } from '@agent/core'

import { ENTITY_NAMES } from '../db'
import type { AppliedRemote, Unreadable } from '../db'
import type { DevicesHost } from './types'
import { pinnedFetch } from './pinned-fetch'

/** What replication needs from the local database (db.ts Store). */
export interface ReplicaStore {
  readonly deviceId: string
  changesAfter(seq: number, limit?: number, skipVia?: string, entities?: readonly string[]): { changes: Change[]; cursor: number; unreadable: Unreadable[] }
  applyRemote(changes: Change[], via?: string): Promise<AppliedRemote>
  logSeq(): number
  onChange(listener: (change?: { entity?: string }) => void): () => void
  localValue(key: string): string | null
  setLocalValue(key: string, value: string): void
  list(entity: 'device'): Promise<DeviceRow[]>
  deletedIds?(entity: 'device'): Set<string>
}

const MAX_WAIT_SECONDS = 55
const PAGE = 500
/** How many passes re-ask for a row that did not land before it is named loudly and the link moves on. */
export const SETTLE_TRIES = 3

/**
 * The entities the first replicating nodes knew (0.2.42). A node only drops a change of an entity it does not know, and
 * its peer still counts it as sent, so a node upgraded from an older version never gets those rows on its own: on its
 * first pass after the upgrade it pulls them once (PeerLink.backfill). Kept per link as `peer_known:<peer>`; a link with
 * no record that has pulled before was made by a version that knew only these.
 */
const FIRST_ENTITIES: readonly string[] = ['chat_item', 'turn', 'memory', 'goal', 'task', 'trigger', 'project', 'device', 'device_command', 'turn_lease']

/** The two sync routes on this node. `bundleVersion` rides along on pull answers so peers know when to re-read it. */
/**
 * This node's own clock as sync answers report it: the RAW wall clock and whether the OS says it is synced. Peers
 * sample it (core sync/peer-clock.ts) to correct a wrong clock; raw, so a corrected node never passes on a guess.
 */
export interface SyncRouteClock {
  rawNow(): number
  isSelfSynced(): boolean | null
}

const SYSTEM_CLOCK: SyncRouteClock = { rawNow: () => Date.now(), isSelfSynced: () => null }

function clockFields(clock: SyncRouteClock, startedAt: number): { now: number; heldMs: number; clockSynced?: boolean } {
  const now = clock.rawNow()
  const synced = clock.isSelfSynced()
  return { now, heldMs: Math.max(0, now - startedAt), ...(synced === null ? {} : { clockSynced: synced }) }
}

export function registerSyncRoutes(host: DevicesHost, store: ReplicaStore, bundleVersion: () => string = () => '', clock: SyncRouteClock = SYSTEM_CLOCK): void {
  host.addRoute({
    method: 'POST',
    path: '/v1/sync/push',
    auth: 'node',
    async handle(req) {
      const startedAt = clock.rawNow()
      const caller = req.deviceId ?? ''
      const body = isRecord(req.body) ? req.body : {}
      const raw = Array.isArray(body['changes']) ? body['changes'] : []
      const changes: Change[] = []
      for (const item of raw) {
        const change = changeFromJson(item)
        if (change !== null) changes.push(change)
      }
      // What this node could not apply is named back: the sender keeps those rows and pushes them again instead of
      // moving its cursor past them (11 Dec 2026).
      const done = changes.length > 0 ? await store.applyRemote(changes, caller) : { applied: 0, refused: [] as RefusedChange[] }
      return {
        status: 200,
        json: { cursor: store.logSeq(), ...(done.refused.length === 0 ? {} : { refused: done.refused }), ...clockFields(clock, startedAt) },
      }
    },
  })

  host.addRoute({
    method: 'GET',
    path: '/v1/sync/pull',
    auth: 'node',
    async handle(req) {
      const startedAt = clock.rawNow()
      const caller = req.deviceId ?? ''
      const since = whole(req.query.get('since') ?? req.query.get('cursor'))
      const wait = Math.min(MAX_WAIT_SECONDS, whole(req.query.get('wait')))
      // Only some entities: a peer backfilling kinds of rows it did not know before. Named back so it knows we did.
      const raw = req.query.get('entities')
      const entities = raw === null || raw === '' ? undefined : raw.split(',').map((e) => e.trim()).filter((e) => e !== '')
      const result = await pullFrom(store, since, wait, caller, req.signal, entities)
      // The caller went away (or the node is stopping): nothing to answer, and the database may be closing.
      if (req.signal.aborted) return { status: 499, json: {} }
      return {
        status: 200,
        json: {
          changes: result.changes.map(changeToJson),
          cursor: result.cursor,
          ...(result.unreadable.length === 0 ? {} : { unreadable: result.unreadable }),
          bundle: bundleVersion(),
          ...(entities === undefined ? {} : { entities }),
          ...clockFields(clock, startedAt),
        },
      }
    },
  })
}

/** Read the log after `since`, holding the request open up to `wait` seconds when there is nothing new. */
export async function pullFrom(
  store: ReplicaStore,
  since: number,
  wait: number,
  caller: string,
  signal?: AbortSignal,
  entities?: readonly string[],
): Promise<{ changes: Change[]; cursor: number; unreadable: Unreadable[] }> {
  // A peer whose cursor is ahead of our log has an old copy of a log we no longer have (this database was reset):
  // start it again from the beginning.
  let cursor = since > store.logSeq() ? 0 : since
  const deadline = Date.now() + wait * 1000
  for (;;) {
    if (signal?.aborted === true) return { changes: [], cursor, unreadable: [] }
    const page = entities === undefined ? store.changesAfter(cursor, PAGE, caller) : store.changesAfter(cursor, PAGE, caller, entities)
    const moved = page.cursor > cursor
    cursor = page.cursor
    // An entry this node cannot read stops the page in front of it and is named back, so the peer asks again rather
    // than being told the row is delivered (11 Dec 2026: a voice row never reached his PC).
    if (page.unreadable.length > 0 || page.changes.length > 0) return page
    // Everything read was the caller's own: keep reading until the log is drained.
    if (moved && store.logSeq() > cursor) continue
    const left = deadline - Date.now()
    if (left <= 0) return { changes: [], cursor, unreadable: [] }
    await changedOrTimeout(store, left, signal)
  }
}

function changedOrTimeout(store: ReplicaStore, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let off: () => void = () => undefined
    const done = (): void => {
      clearTimeout(timer)
      off()
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    off = store.onChange(() => {
      // Let the write that announced itself finish (a batch announces after it commits).
      setTimeout(done, 0)
    })
    signal?.addEventListener('abort', done, { once: true })
  })
}

// ---- the peer links ----------------------------------------------------------------------------------------

export interface PeerTarget {
  id: string
  name: string
  urls: string[]
  fp: string
}

export interface ReplicatorDeps {
  store: ReplicaStore
  /** This node's device id (the id other nodes know it by). */
  selfId: () => string
  /** The pass this node was given when it paired (valid at every brain in the mesh), or null before pairing. */
  pass: () => string | null
  /** A sync client for one address of a peer. Default: pinned https (the peer's fingerprint). Tests pass plain http. */
  clientFor?: (url: string, peer: PeerTarget, pass: string) => SyncClient
  /** The peers to replicate with. Default: the device rows (brains, not revoked, not us, with addresses). */
  peers?: () => Promise<PeerTarget[]>
  /** A peer's bundle version changed (or it was seen for the first time): read its bundle and return whether the read succeeded. */
  onBundleVersion?: (peer: PeerTarget, version: string, url: string) => Promise<boolean>
  /** A peer link went from working to failing or back (Settings, Home and the rail show it). */
  onLinkState?: () => void
  /**
   * After every good pull, with the peer's bundle version (may be ''). Lets this node push its own bundle to a peer
   * that cannot reach it to read it (a joining node behind a userspace VPN or a firewall that only hears from us).
   */
  afterPull?: (peer: PeerTarget, version: string, url: string) => void
  /** The entities this node replicates (default: all it knows, db.ts). Tests pass fewer to act as an older node. */
  entities?: readonly string[]
  /** Long-poll window, seconds. */
  waitSeconds?: number
  /** How often the peer list is read again. */
  refreshMs?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  log?: (line: string) => void
  /** 0 to 1, for the jitter on the retry pause (tests pass a fixed one). */
  jitter?: () => number
  /**
   * A link just stopped working: every way this computer had to the peer was tried (devices/pinned-fetch.ts). The
   * node uses it to look at its own network once, a sleep or a dropped proxy being likelier than a peer gone for
   * good (devices/link-heal.ts, 11 Dec 2026). Called once per change, never per attempt.
   */
  onUnreachable?: (peer: PeerTarget, info: { reason: string; sinceLastOk: number | null }) => void
  /** Every answer that carried the peer's clock (core PeerClock.sample), with our raw clock around it. */
  onPeerTime?: (peer: PeerTarget, time: PeerTime) => void
  /** Our raw clock for those samples (default Date.now; tests pass a skewed one). */
  rawClock?: () => number
}

/** The brains among the device rows: the only devices this node dials and shows its pass to. */
export async function peersFromRows(store: ReplicaStore, selfId: string): Promise<PeerTarget[]> {
  const rows = await store.list('device')
  return rows
    .filter((row) => !row.revoked && row.id !== selfId && row.urls.length > 0 && row.roles.includes('brain'))
    .sort((a, b) => compareDeviceOrder(a, b))
    .map((row) => ({ id: row.id, name: row.name, urls: [...row.urls], fp: row.fp }))
}

/**
 * The device rows' peers plus the peers known from pairing (headless node.json brains, joined peers). A row wins on
 * who the peer is (revoked stays revoked, its fingerprint, its name), but the addresses known from pairing are still
 * tried after the row's own. Without that, a row written while the peer's VPN was down (LAN address only) cuts this
 * node off for good: the fresh row can only come from the peer it can no longer reach.
 */
export function mergePeers(rows: DeviceRow[], extra: PeerTarget[], selfId: string, forgotten?: ReadonlySet<string>): PeerTarget[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const given = new Map<string, PeerTarget>()
  for (const peer of extra) if (peer.id !== selfId && peer.fp !== '' && peer.urls.length > 0 && !given.has(peer.id)) given.set(peer.id, peer)
  const out: PeerTarget[] = []
  for (const row of [...rows].sort((a, b) => compareDeviceOrder(a, b))) {
    if (row.revoked || row.id === selfId || !row.roles.includes('brain')) continue
    const known = given.get(row.id)
    const sameKey = known !== undefined && known.fp === row.fp
    const urls = [...row.urls, ...(sameKey ? known.urls.filter((url) => !row.urls.includes(url)) : [])]
    if (urls.length === 0) continue
    out.push({ id: row.id, name: row.name, urls, fp: row.fp })
  }
  for (const peer of given.values()) if (!byId.has(peer.id) && forgotten?.has(peer.id) !== true) out.push({ ...peer, urls: [...peer.urls] })
  return out
}

/** What Settings and the log say about one link: up, trying again, or not paired yet. */
export interface LinkStatus {
  peer: string
  /** The link answered on its last pass. */
  ok: boolean
  /** 'up', 'trying' (a pause, then another try) or 'idle' (no pass yet). A peer is never parked as unreachable. */
  state: 'up' | 'trying' | 'idle'
  error: string | null
  lastAt: number | null
  /** Tries since it last worked. */
  attempts: number
  /** When the next try is due, if one is scheduled. */
  nextAt: number | null
}

export class Replicator {
  private readonly links = new Map<string, PeerLink>()
  private timer: ReturnType<typeof setInterval> | null = null
  private offChange: (() => void) | null = null
  private peersTimer: ReturnType<typeof setTimeout> | null = null
  private running = false

  constructor(private readonly deps: ReplicatorDeps) {}

  start(): void {
    if (this.running) return
    this.running = true
    this.offChange = this.deps.store.onChange((change) => {
      for (const link of this.links.values()) link.nudge()
      // A device paired, changed or was taken out: read the peers again now, not at the next 15 s check, so a brain
      // that just joined is replicated with from its first turn.
      if (change?.entity === 'device' && this.peersTimer === null) {
        this.peersTimer = setTimeout(() => {
          this.peersTimer = null
          if (this.running) void this.reconcile(true)
        }, 100)
      }
    })
    void this.reconcile(true)
    this.timer = setInterval(() => void this.reconcile(true), this.deps.refreshMs ?? 15_000)
  }

  stop(): void {
    this.running = false
    if (this.peersTimer !== null) clearTimeout(this.peersTimer)
    this.peersTimer = null
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.offChange?.()
    this.offChange = null
    for (const link of this.links.values()) link.stop()
    this.links.clear()
  }

  /** Read the peer list again: start links to new peers, stop links to ones that went away or were revoked. */
  refresh(): Promise<void> {
    return this.reconcile(this.running)
  }

  private async reconcile(startLoops: boolean): Promise<void> {
    let peers: PeerTarget[]
    try {
      peers = this.deps.peers !== undefined ? await this.deps.peers() : await peersFromRows(this.deps.store, this.deps.selfId())
    } catch {
      return
    }
    const wanted = new Set(peers.map((peer) => peer.id))
    for (const [id, link] of this.links) {
      if (!wanted.has(id)) {
        link.stop()
        this.links.delete(id)
      }
    }
    for (const peer of peers) {
      const existing = this.links.get(peer.id)
      if (existing !== undefined) {
        existing.update(peer)
        continue
      }
      const link = new PeerLink(peer, this.deps)
      this.links.set(peer.id, link)
      if (startLoops) link.start()
    }
  }

  /**
   * The computer just woke, or its network changed (devices/link-heal.ts): try every link at once, from a short
   * pause again, instead of waiting out a backoff that was meant for a peer that was switched off.
   */
  resumeAll(reason: string): void {
    for (const link of this.links.values()) link.resume(reason)
  }

  /** Retry now, keeping the current pause (a peer's addresses changed). */
  nudgeAll(): void {
    for (const link of this.links.values()) link.nudge()
  }

  /** One push and pull with every peer, now, without a long poll. For tests and "sync now". */
  async syncOnce(): Promise<void> {
    await this.reconcile(this.running)
    await Promise.all([...this.links.values()].map((link) => link.passNow()))
  }

  status(): LinkStatus[] {
    return [...this.links.values()].map((link) => link.status())
  }
}

class PeerLink {
  private stopped = false
  private pullController: AbortController | null = null
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null
  /** Local changes not yet pushed (set by nudge, cleared as a push starts). */
  private dirty = false
  private wake: (() => void) | null = null
  private lock: Promise<unknown> = Promise.resolve()
  private lastError: string | null = null
  private lastOkAt: number | null = null
  private goodUrl = 0
  /** Tries since the link last worked, and the pause before the next one (jittered). */
  private attempts = 0
  private backoff: number
  private nextAt: number | null = null
  private downSince: number | null = null
  /** The address that last carried the link, for the one line that says it is back. */
  private lastGoodUrl = ''
  private bundleSeen: string | null = null
  private bundlePending = false
  /** Rows this link could not take yet, and how many passes have asked for them again. */
  private readonly unsettled = new Map<string, number>()
  /** The client of the long poll in flight: a local change is pushed on it beside the poll instead of cutting it. */
  private polling: SyncClient | null = null
  private sidePushing = false
  private sideAgain = false
  private pushLock: Promise<unknown> = Promise.resolve()

  constructor(
    private peer: PeerTarget,
    private readonly deps: ReplicatorDeps,
  ) {
    this.backoff = deps.initialBackoffMs ?? 2_000
  }

  /**
   * The peer's addresses changed (it moved, woke on another network, re-advertised): try again at once on the new
   * list, from a short pause, rather than sitting out a growing one for an address that may no longer exist.
   */
  update(peer: PeerTarget): void {
    const before = JSON.stringify(this.peer.urls)
    this.peer = peer
    if (JSON.stringify(peer.urls) !== before) {
      this.backoff = this.deps.initialBackoffMs ?? 2_000
      this.wake?.()
    }
  }

  start(): void {
    void this.loop()
  }

  stop(): void {
    this.stopped = true
    this.pullController?.abort()
    if (this.nudgeTimer !== null) clearTimeout(this.nudgeTimer)
    this.wake?.()
  }

  /**
   * A local change: cut the long poll short so it is pushed now. The first change after a quiet spell goes at once
   * (a brain that dies right after starting a turn has still handed its lease on); more changes within 200 ms are
   * pushed together right after.
   */
  nudge(): void {
    this.dirty = true
    // The peer could not be reached last time (switched off, away): the change waits for the next retry, which
    // pushes it. Cutting the backoff short here made every local write a new connection attempt, so a node working
    // beside a peer that is off dialled it several times a second for hours.
    if (this.lastError !== null) return
    // A long poll is open: push beside it. Cutting the poll short closed its connection, and over a relayed VPN path
    // every new connection is a handshake that may time out (29 Oct 2026).
    if (this.polling !== null) {
      this.sidePush(this.polling)
      return
    }
    if (this.nudgeTimer !== null) return
    this.pullController?.abort()
    this.wake?.()
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null
      if (!this.dirty) return
      this.pullController?.abort()
      this.wake?.()
    }, 200)
  }

  status(): LinkStatus {
    return {
      peer: this.peer.id,
      ok: this.lastError === null && this.lastOkAt !== null,
      state: this.downSince !== null ? 'trying' : this.lastOkAt !== null ? 'up' : 'idle',
      error: this.lastError,
      lastAt: this.lastOkAt,
      attempts: this.attempts,
      nextAt: this.nextAt,
    }
  }

  /** Try again now, from the short pause (a resume, or a heal that just ran). */
  resume(reason: string): void {
    if (this.lastError === null) return
    this.backoff = this.deps.initialBackoffMs ?? 2_000
    this.nextAt = null
    this.deps.log?.(`devices: trying ${this.peer.name} again now (${reason})`)
    this.wake?.()
  }

  /** Whether the link last worked, to tell when that changes ('idle' before its first pass). */
  private state: 'up' | 'trying' | 'idle' = 'idle'
  /** The same, as a yes or no, for the window's up/down event (a link that never worked is not news). */
  private wasUp = false

  passNow(): Promise<boolean> {
    this.pullController?.abort()
    return this.serial(() => this.pass(0)).then((ok) => {
      this.noteState()
      return ok
    })
  }

  /**
   * One line per change, never one per attempt (11 Dec 2026): a node whose peer is asleep would otherwise say so
   * every forty seconds all night, which is how the morning's log read. The link stays "trying" throughout, and is
   * never parked as unreachable.
   */
  private noteState(): void {
    const next: 'up' | 'trying' | 'idle' = this.lastError !== null ? 'trying' : this.lastOkAt !== null ? 'up' : 'idle'
    if (next === this.state) return
    const before = this.state
    this.state = next
    if (next === 'trying') {
      this.downSince = Date.now()
      this.attempts = 0
      const reason = this.lastError ?? 'no answer'
      this.deps.log?.(`devices: could not reach ${this.peer.name}: ${reason} (trying every address it holds, with a growing pause)`)
      const peer = this.peer
      // How long since this link last worked: minutes without a word and then a failure is a machine that slept.
      this.deps.onUnreachable?.(peer, { reason, sinceLastOk: this.lastOkAt === null ? null : Date.now() - this.lastOkAt })
    } else if (next === 'up' && before === 'trying') {
      const down = this.downSince
      this.downSince = null
      this.attempts = 0
      const how = down === null ? '' : ` after ${wordsSince(Date.now() - down)}`
      this.deps.log?.(`devices: ${this.peer.name} is back${how}${this.lastGoodUrl === '' ? '' : ` (${this.lastGoodUrl})`}`)
    }
    // The window hears about up and down, not about a first try: a link that was never up has not changed.
    const up = next === 'up'
    if (up !== this.wasUp) {
      this.wasUp = up
      this.deps.onLinkState?.()
    }
  }

  private async loop(): Promise<void> {
    const max = this.deps.maxBackoffMs ?? 60_000
    while (!this.stopped) {
      const ok = await this.serial(() => this.pass(this.deps.waitSeconds ?? 25))
      if (this.stopped) break
      this.noteState()
      if (ok) {
        this.backoff = this.deps.initialBackoffMs ?? 2_000
        this.nextAt = null
        this.attempts = 0
        continue
      }
      this.attempts += 1
      this.nextAt = Date.now() + this.backoff
      await this.sleep(this.backoff)
      if (this.stopped) break
      this.nextAt = null
      this.backoff = this.pauseAfter(this.backoff, max)
    }
  }

  private pauseAfter(current: number, max: number): number {
    return linkPause(current, max, this.deps.jitter ?? Math.random)
  }

  /** Push what is new on the poll's client; more changes while it runs go right after. A failure hands it to the loop. */
  private sidePush(client: SyncClient): void {
    if (this.sidePushing) {
      this.sideAgain = true
      return
    }
    this.sidePushing = true
    void (async () => {
      try {
        do {
          this.sideAgain = false
          this.dirty = false
          await this.pushLocked(client)
        } while (this.sideAgain && !this.stopped)
      } catch {
        // The loop takes it from here: cut the poll, and the next pass pushes and reports the error.
        this.dirty = true
        this.pullController?.abort()
      } finally {
        this.sidePushing = false
      }
    })()
  }

  /** One push at a time per link (the loop's and a side push), so the push cursor only moves forward. */
  private pushLocked(client: SyncClient): Promise<void> {
    const result = this.pushLock.then(
      () => this.pushAll(client),
      () => this.pushAll(client),
    )
    this.pushLock = result.catch(() => undefined)
    return result
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.lock.then(work, work)
    this.lock = result.catch(() => undefined)
    return result
  }

  private key(which: 'push' | 'pull' | 'known' | 'backfill'): string {
    return `peer_${which}:${this.peer.id}`
  }

  private cursorOf(which: 'push' | 'pull'): number {
    return whole(this.deps.store.localValue(this.key(which)))
  }

  /** Push what the peer has not seen, then pull what it has. False when the peer could not be reached. */
  private async pass(waitSeconds: number): Promise<boolean> {
    const pass = this.deps.pass()
    if (pass === null || pass === '' || this.peer.urls.length === 0) {
      this.lastError = 'Not paired yet.'
      return false
    }
    const order = this.peer.urls.map((_, i) => (i + this.goodUrl) % this.peer.urls.length)
    let lastError = 'unreachable'
    for (const index of order) {
      const url = this.peer.urls[index] ?? ''
      try {
        const client = this.client(url, pass)
        this.dirty = false
        await this.pushLocked(client)
        if (this.stopped) return false
        await this.backfill(client)
        if (this.stopped) return false
        const controller = new AbortController()
        this.pullController = controller
        // A nudge that landed while we pushed: do not sit in a long poll with fresh local work waiting.
        const wait = this.dirty ? 0 : waitSeconds
        let pulled
        try {
          if (wait > 0) this.polling = client
          pulled = await client.pull(this.cursorOf('pull'), { wait, signal: controller.signal })
        } catch (error) {
          if (isAbort(error) && !this.stopped) {
            // Cut short by a nudge: a good pass, go round again to push.
            this.goodUrl = index
            this.lastGoodUrl = url
            this.lastError = null
            this.lastOkAt = Date.now()
            return true
          }
          throw error
        } finally {
          if (this.pullController === controller) this.pullController = null
          this.polling = null
        }
        this.noteTime(client)
        const done = pulled.changes.length > 0 ? await this.deps.store.applyRemote(pulled.changes, this.peer.id) : { applied: 0, refused: [] as RefusedChange[] }
        // Taken as given, even when it went back: the peer's log was reset and it starts us again from there. Rows that
        // did NOT land are the one exception: the cursor stops in front of them so the next pass asks again (11 Dec 2026).
        this.deps.store.setLocalValue(this.key('pull'), String(this.settle(pulled, this.cursorOf('pull'), done.refused)))
        const version = pulled.bundle ?? ''
        const readBundle = this.deps.onBundleVersion
        if (readBundle !== undefined && version !== '' && version !== this.bundleSeen && !this.bundlePending) {
          this.bundlePending = true
          void readBundle(this.peer, version, url)
            .then((read) => { if (read) this.bundleSeen = version })
            .catch(() => undefined)
            .finally(() => { this.bundlePending = false })
        }
        this.deps.afterPull?.(this.peer, version, url)
        this.goodUrl = index
        this.lastGoodUrl = url
        this.lastError = null
        this.lastOkAt = Date.now()
        return true
      } catch (error) {
        if (this.stopped) return false
        lastError = error instanceof Error ? error.message : 'unreachable'
      }
    }
    this.lastError = lastError
    return false
  }

  /**
   * Rows of entities this node did not know when it last pulled from the peer (it was upgraded): the peer counted them
   * as sent, so read them once, only those entities, from the start of its log. A peer too old to filter answers with
   * everything, which applies the same (idempotent) and only costs a full read once.
   */
  private async backfill(client: SyncClient): Promise<void> {
    const mine = this.deps.entities ?? ENTITY_NAMES
    const recorded = this.deps.store.localValue(this.key('known'))
    const known = recorded !== null && recorded !== '' ? recorded.split(',') : this.cursorOf('pull') > 0 ? FIRST_ENTITIES : mine
    const missing = mine.filter((entity) => !known.includes(entity))
    if (missing.length > 0) {
      let cursor = whole(this.deps.store.localValue(this.key('backfill')))
      let rows = 0
      for (let round = 0; round < 100_000 && !this.stopped; round++) {
        const page = await client.pull(cursor, { wait: 0, entities: missing })
        if (page.changes.length > 0) await this.deps.store.applyRemote(page.changes, this.peer.id)
        rows += page.changes.length
        if (page.cursor <= cursor) break
        cursor = page.cursor
        this.deps.store.setLocalValue(this.key('backfill'), String(cursor))
      }
      if (this.stopped) return
      this.deps.store.setLocalValue(this.key('backfill'), '0')
      this.deps.log?.(`devices: read ${missing.join(', ')} from ${this.peer.name} once (${rows} changes): this node did not know them before`)
    }
    if (recorded !== mine.join(',')) this.deps.store.setLocalValue(this.key('known'), mine.join(','))
  }

  private async pushAll(client: SyncClient): Promise<void> {
    for (let round = 0; round < 1000; round++) {
      const from = this.cursorOf('push')
      const page = this.deps.store.changesAfter(from, PAGE, this.peer.id)
      if (page.cursor === from) return
      if (page.changes.length > 0) {
        const pushed = await client.pushDetailed(this.deps.selfId(), page.changes)
        this.noteTime(client)
        const again = this.askAgain(pushed.refused, 'does not take')
        if (again.length > 0) {
          // The peer could not apply rows in this page: keep them and push them again instead of moving past them.
          const seqs = new Map(page.changes.map((change) => [change.id, change.seq ?? 0]))
          const first = again.map((row) => ({ row, seq: seqs.get(row.id) ?? 0 })).sort((a, b) => a.seq - b.seq)[0]!
          this.deps.store.setLocalValue(this.key('push'), String(this.settleRefusals(`${first.row.entity}:${first.row.id}`, first.row.reason, first.seq, from, page.cursor)))
          return
        }
      }
      this.deps.store.setLocalValue(this.key('push'), String(page.cursor))
    }
  }

  /**
   * Where this link's cursor goes after a page: the page's own cursor, or, when a row did not land, in front of the
   * first one so the next pass asks for it again. A row that stays unreadable is named loudly after a few tries and
   * the link moves on, so one bad row can never stall every message behind it (11 Dec 2026).
   */
  private settle(pulled: { cursor: number; invalid: number; unreadable: Array<{ entity: string; id: string; seq: number; reason: string }>; changes: Change[] }, asked: number, refused: RefusedChange[]): number {
    const blocked: Array<{ key: string; seq: number; why: string }> = []
    for (const row of pulled.unreadable) blocked.push({ key: `${row.entity}:${row.id}`, seq: row.seq, why: row.reason })
    const again = this.askAgain(refused, 'may not send')
    if (again.length > 0) {
      const seqs = new Map(pulled.changes.map((change) => [change.id, change.seq ?? 0]))
      for (const row of again) blocked.push({ key: `${row.entity}:${row.id}`, seq: seqs.get(row.id) ?? 0, why: row.reason })
    }
    // An answer carrying items that are not changes at all names no seq: the whole page is read again.
    if (pulled.invalid > 0) blocked.push({ key: `page:${asked}`, seq: 0, why: `${pulled.invalid} item(s) in the page are not changes` })
    if (blocked.length === 0) return pulled.cursor
    blocked.sort((a, b) => a.seq - b.seq)
    const first = blocked[0]!
    return this.settleRefusals(first.key, first.why, first.seq, asked, pulled.cursor)
  }

  /** The refusals worth another try. Ones the sender's role settles are said once, as a count, and passed over. */
  private askAgain(refused: RefusedChange[], how: string): RefusedChange[] {
    const final = refused.filter((row) => row.final === true)
    if (final.length > 0) this.deps.log?.(`devices: ${this.peer.name} ${how} ${final.length} change(s) (${final[0]?.reason ?? ''})`)
    return refused.filter((row) => row.final !== true)
  }

  /** Keep the cursor in front of `seq` for a few passes, then say so loudly and let it go. */
  private settleRefusals(key: string, why: string, seq: number, from: number, page: number): number {
    const tries = (this.unsettled.get(key) ?? 0) + 1
    this.unsettled.set(key, tries)
    if (tries <= SETTLE_TRIES) {
      this.deps.log?.(`devices: asking ${this.peer.name} again for ${key} (${why})`)
      return Math.max(0, Math.min(page, Math.max(from, seq - 1)))
    }
    this.unsettled.delete(key)
    this.deps.log?.(`devices: could not take ${key} from ${this.peer.name} after ${tries} tries (${why}); going on`)
    return page
  }

  private client(url: string, pass: string): SyncClient {
    const client = this.deps.clientFor !== undefined ? this.deps.clientFor(url, this.peer, pass) : new SyncClient(url, pass, pinnedFetch(this.peer.fp))
    if (this.deps.rawClock !== undefined) client.rawClock = this.deps.rawClock
    return client
  }

  /** The peer's clock from the answer just read, once per answer. */
  private noteTime(client: SyncClient): void {
    const time = client.lastPeerTime
    if (time === null) return
    client.lastPeerTime = null
    try {
      this.deps.onPeerTime?.(this.peer, time)
    } catch {
      // A clock sample is never worth failing a sync pass for.
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        if (this.wake === done) this.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }
}

/**
 * The next pause between tries of one link: twice as long, up to `max`, with jitter so a hundred nodes coming back
 * from the same outage (a router reboot, a VPN restart) do not hammer a peer in step. The jitter only ever shortens
 * or slightly stretches the pause (0.85x to 1.15x), and a pause never goes below a second.
 */
export function linkPause(current: number, max: number, random: () => number = Math.random): number {
  const stretched = Math.round(current * 2 * (0.85 + 0.3 * random()))
  return Math.min(Math.max(stretched, 1_000), max)
}

/** "12 s", "3 min", "2 h": how long a link was down, for the one line that says it is back. */
function wordsSince(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 90) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} min`
  return `${Math.round(minutes / 60)} h`
}

function whole(value: string | null | undefined): number {
  const n = Number(value ?? '')
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
