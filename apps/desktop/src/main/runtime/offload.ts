/**
 * Offload (docs/devices-protocol.md s12): helpers, project chats and routine runs placed on another brain, so the
 * computer the person is using keeps its resources, while everything looks and behaves there as if it ran locally.
 *
 * It rides on what replication already carries. The helper's own rows (its card, steps, transcript) are written by
 * the brain that runs it and replicate back, so every screen shows them like a local helper's. What is new is one
 * synced row kind, `job`:
 *  - `node` rows: every brain beats its own capacity (the AI accounts it can run, how many helpers it takes from
 *    other devices, how many run now, whether it has a browser) every 20 s. A brain with no fresh row gets nothing.
 *  - `msg` rows: one message to one brain about one helper or chat: start, steer, push, stop, answer, decide (to the
 *    brain running it), result and bounce (back to the brain that placed it), post and chatstop (a project chat that
 *    runs elsewhere). The receiver marks each `done` once handled.
 *  - `claim` rows: which brain owns a project chat (`chat-<id>`), and which brain runs one slot of a routine.
 * Exactly one brain runs a helper: the one that holds its job lease (runtime/turns.ts). A runner that dies is taken
 * over by the lease failover, and a start nobody took is taken back here.
 *
 * Nothing here is on while Devices is off (no self id), or while no other brain beats a fresh node row: both apps
 * then work exactly as before, alone.
 */
import { hostname } from 'node:os'

import { MAIN_CHAT, type DataChange, type DeviceRow, type JobRow } from '@agent/core'

import type { DataStore } from './data'
import { appNow } from '../clock/app-clock'

export const NODE_BEAT_MS = 20_000
/** A node row older than this is a brain that is gone or switched off: nothing is placed on it. */
export const NODE_FRESH_MS = 75_000
/**
 * The safety sweep for messages. A message is handled the moment its row arrives (store.onChange); the sweep only
 * catches one whose event was missed. It was a read every 3 s, all day, on an idle app.
 */
export const SCAN_MS = 60_000
/** A message that could not be handled yet (its card has not arrived) is looked at again this soon. */
export const RETRY_SCAN_MS = 3_000
/** A start nobody took within this long (no job lease) is run where it was placed from. */
export const TAKE_BACK_MS = 45_000
/**
 * A routine slot belongs to its home brain (the one placement picks, or the one the routine is pinned to). Another
 * brain only stands in for it when every brain ahead of it has not been heard from for this long: the lease on the
 * slot has run out. Shorter than that, a quiet or cut-off home brain keeps the slot and the others stand down.
 * See docs/devices-routine-claims.md.
 */
export const SLOT_STANDIN_MS = 15 * 60_000
/** Kept for older callers; a slot is no longer taken after this wait (see SLOT_STANDIN_MS). */
export const ROUTINE_GRACE_MS = 90_000
/** Handled messages are kept this long, then removed. */
const KEEP_DONE_MS = 24 * 3_600_000

export interface NodeCapacity {
  name: string
  kind: string
  /** The AI accounts (ids) this brain can run now: a key it holds, or a plan it is signed in to. */
  accounts: string[]
  /** Most helpers it takes from other devices at once; 0 = none, NO_LIMIT_CAP = no limit (the default). */
  cap: number
  /** Helpers running on it now. */
  active: number
  /** It has a browser for the browser tools (only its own sign-ins, none of another computer's). */
  browser: boolean
  /** It answers a main-chat message another brain already stored (post with `item`): older brains wrote it twice. */
  mainPost?: boolean
  /** It can run a helper tapped by the person and return its answer directly to them. */
  givenHelpers?: boolean
}

/**
 * A brain's claim on one routine slot: `key` is the slot's idempotency key (same on every brain), `fence` the token
 * the claim was written with (it rises each time the slot is claimed again), `verify` asks the store whether this brain
 * still holds the claim (the row is still its own, at the same fence).
 */
export interface SlotClaim {
  key: string
  fence: number
  verify: () => Promise<boolean>
}

export type JobOp = 'start' | 'steer' | 'push' | 'stop' | 'answer' | 'decide' | 'result' | 'bounce' | 'post' | 'chatstop'

// A model refusal is specific to the engine on this device. It must not
// take the whole account out of service or cause a change of model.
export const MODEL_UNSUPPORTED = /model is not supported when using Codex with a ChatGPT account/i

export interface PlaceRequest {
  modelFallback?: boolean
  givenHelper?: boolean
  /** What the job is: its brief (and label). */
  text: string
  /** The AI account it runs on. */
  account: string
  /** Where it was asked to run: '' or 'best', 'here', or a device by name or id. */
  device?: string
  /** It works in a project folder on this computer. */
  localFolder?: boolean
  /** This computer's own names (device name, host name): a brief that names one needs this computer. Filled in by place(). */
  selfNames?: string[]
  /**
   * Why this computer is busy now ('' or unset when it is not): short of memory or disk, CPU high, or more helpers
   * than it runs comfortably. A job asked to run "here" that does not need this computer then goes to a free server.
   */
  busy?: string
}

/** Does the text name this device (its whole name, not part of a word)? Names under 3 characters never count. */
export function namesDevice(text: string, name: string): boolean {
  const wanted = name.trim()
  if (wanted.length < 3) return false
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}($|[^A-Za-z0-9])`, 'i').test(text)
}

export interface PlaceCandidate {
  id: string
  name: string
  kind: string
  up: boolean
  capacity: NodeCapacity
}

export interface PlaceResult {
  /** The brain to run it on, or null for here. */
  device: string | null
  name: string
  why: string
}

/** Words for "on this computer". */
const HERE = new Set(['here', 'this', 'local', 'this computer', 'this device', 'here only', 'pc', 'this pc'])
const BEST = new Set(['', 'best', 'auto', 'any', 'anywhere'])

/**
 * A job that needs the computer it was asked on: its files and folders, its screen, its signed-in browser, its
 * installed apps. Everything else may run elsewhere (research, reading pages, writing, code that lives in a repo
 * the other brain has, long jobs).
 */
export const NEEDS_HERE =
  /([a-z]:\\|\\\\wsl|%appdata%|\b(this (computer|pc|laptop|machine|device)|my (computer|pc|laptop|desktop|screen|files?|folders?|downloads|documents|pictures|browser)|downloads folder|desktop app|on (the|my) screen|screenshots?|clipboard|signed[- ]in|logged[- ]in|log ?in to|sign ?in to|install (it|the app|on)|open (it|the app|the file|the folder)|webcam|microphone|printer|usb|bluetooth|window(s)? (settings|explorer)|in the app|app window|settings page)\b)/i

/** Jobs that are worth sending away first (only for the reason line; every other job may go too). */
export const HEAVY =
  /\b(research|scrape|scraping|crawl|compare|survey|analy[sz]e|build|compile|test suite|run the tests|deploy|benchmark|download|transcribe|summari[sz]e|report|audit|migrat|index|search the web|find out)\b/i

/** Matches a device by id or name, forgiving about case and spaces. */
export function matchDevice<T extends { id: string; name: string }>(list: T[], ref: string): T | null {
  const wanted = ref.trim().toLowerCase()
  if (wanted === '') return null
  return (
    list.find((each) => each.id.toLowerCase() === wanted) ??
    list.find((each) => each.name.toLowerCase() === wanted) ??
    list.find((each) => each.name.toLowerCase().includes(wanted)) ??
    null
  )
}

function fits(candidate: PlaceCandidate, account: string): boolean {
  const cap = candidate.capacity
  return candidate.up && cap.cap > 0 && cap.active < cap.cap && cap.accounts.includes(account)
}

function load(candidate: PlaceCandidate): number {
  return candidate.capacity.cap <= 0 ? 1 : candidate.capacity.active / candidate.capacity.cap
}

/**
 * Where one job runs. `mode` is this brain's setting (helpersRunOn: best, here, or a device id); a device the job
 * names wins over it. 'best': a job that needs this computer stays; anything else goes to a linked server that can
 * run its AI and has room (the least busy first); with none, it stays. A server only hands work to a computer when
 * the job needs that computer. Never a brain that cannot run the job's AI, is offline, or is full.
 */
export function choosePlacement(req: PlaceRequest, peers: PlaceCandidate[], selfKind: string, mode: string): PlaceResult {
  const candidates = req.givenHelper === true ? peers.filter((each) => each.capacity.givenHelpers === true) : peers
  const here = (why: string): PlaceResult => ({ device: null, name: '', why })
  if (req.modelFallback) {
    const next = candidates.filter(c => fits(c, req.account)).sort((a, b) =>
      Number(b.kind === 'server') - Number(a.kind === 'server') || load(a) - load(b))[0]
    return next ? { device: next.id, name: next.name, why: 'local engine refused this model' } : here('no other engine available')
  }
  const named = (req.device ?? '').trim()
  const want = named === '' ? mode.trim() : named
  const lower = want.toLowerCase()
  const needsHere = req.localFolder === true || NEEDS_HERE.test(req.text) || (req.selfNames ?? []).some((each) => namesDevice(req.text, each))
  if (HERE.has(lower)) {
    // Asked for "here" on this one job (not the person's setting), the computer is busy, and nothing in the job needs
    // it: a free server takes it, so this computer keeps working (30 Oct 2026, hangs under eleven helpers).
    const busy = (req.busy ?? '').trim()
    if (named !== '' && busy !== '' && !needsHere && selfKind !== 'server') {
      const server = candidates.filter((each) => each.kind === 'server' && fits(each, req.account)).sort((a, b) => load(a) - load(b))[0]
      if (server !== undefined) return { device: server.id, name: server.name, why: `${busy}, and it does not need this computer` }
    }
    return here('asked to run here')
  }

  if (!BEST.has(lower)) {
    const found = matchDevice(candidates, want)
    if (found === null) return here(named === '' ? 'the device set for helpers is not linked' : `no linked brain called ${want}`)
    if (!found.up) return here(`${found.name} is offline`)
    if (!found.capacity.accounts.includes(req.account)) return here(`${found.name} cannot run that AI`)
    if (found.capacity.cap <= 0) return here(`${found.name} takes no work from other devices`)
    if (found.capacity.active >= found.capacity.cap) return here(`${found.name} is full`)
    return { device: found.id, name: found.name, why: 'asked for' }
  }

  if (needsHere) {
    if (selfKind !== 'server') return here('it needs this computer')
    const computer = candidates.filter((each) => each.kind !== 'server' && fits(each, req.account)).sort((a, b) => load(a) - load(b))[0]
    return computer === undefined ? here('no computer free for it') : { device: computer.id, name: computer.name, why: 'it needs a computer' }
  }
  if (selfKind === 'server') return here('a server runs its own work')
  const server = candidates.filter((each) => each.kind === 'server' && fits(each, req.account)).sort((a, b) => load(a) - load(b))[0]
  if (server === undefined) return here('no server free for it')
  return { device: server.id, name: server.name, why: HEAVY.test(req.text) ? 'heavy work' : 'spares this computer' }
}

export interface OffloadDeps {
  store: DataStore & { onChange(listener: (change: DataChange) => void): () => void }
  /** This brain's device id while Devices is on, '' while it is off (then nothing is placed or taken). */
  selfId: () => string
  /** Every id that has meant this brain. */
  isSelf: (id: string) => boolean
  /** Is that brain reachable now (its replication link is up)? */
  reachable: (id: string) => boolean
  /** This brain's capacity now. */
  capacity: () => NodeCapacity
  /** Settings helpersRunOn: best, here, or a device id. */
  mode: () => string
  /**
   * The AI account the main chat is set to (resolved pick id). A brain that cannot run it (its plan is not signed in
   * there, its key is not there) must not hold the main chat: the talk goes to a device that can, so ONE sign-in
   * serves every linked device instead of each machine signing in on its own (11 Dec 2026). '' = no pick: any account.
   */
  mainAccount?: () => string
  /** One message for this brain. False: not ready for it yet (its rows have not arrived), try again later. */
  handle: (msg: JobRow) => Promise<boolean>
  now?: () => number
  beatMs?: number
  scanMs?: number
  /** How soon a message that could not be handled yet is looked at again. */
  retryScanMs?: number
  log?: (line: string, detail?: Record<string, unknown>) => void
}

export class Offload {
  private readonly now: () => number
  private offChange: (() => void) | null = null
  private beatTimer: ReturnType<typeof setInterval> | null = null
  private scanTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly handling = new Set<string>()
  private scanning: Promise<void> | null = null
  private rescan = false
  /** Routine slots this brain saw due but left to the preferred brain, and since when. */
  private readonly routineWait = new Map<string, number>()

  constructor(private readonly deps: OffloadDeps) {
    this.now = deps.now ?? appNow
  }

  start(): void {
    if (this.offChange !== null) return
    this.offChange = this.deps.store.onChange((change) => {
      if (change.entity !== 'job') return
      const row = change.row as JobRow | undefined
      if (change.reset === true || (row !== undefined && row.kind === 'msg' && row.status === 'sent' && this.deps.isSelf(row.device))) void this.scan()
    })
    this.beatTimer = setInterval(() => void this.beat().catch(() => undefined), this.deps.beatMs ?? NODE_BEAT_MS)
    this.beatTimer.unref?.()
    this.scanTimer = setInterval(() => void this.scan(), this.deps.scanMs ?? SCAN_MS)
    this.scanTimer.unref?.()
    void this.beat().catch(() => undefined)
    void this.scan()
  }

  stop(): void {
    this.offChange?.()
    this.offChange = null
    if (this.beatTimer !== null) clearInterval(this.beatTimer)
    if (this.scanTimer !== null) clearInterval(this.scanTimer)
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.beatTimer = null
    this.scanTimer = null
  }

  selfId(): string {
    return this.deps.selfId()
  }

  isSelf(id: string): boolean {
    return id !== '' && this.deps.isSelf(id)
  }

  up(id: string): boolean {
    return id !== '' && !this.isSelf(id) && this.deps.reachable(id)
  }

  /** Writes this brain's node row now (also every 20 s). */
  async beat(): Promise<void> {
    const self = this.deps.selfId()
    if (self === '') return
    const capacity = this.deps.capacity()
    await this.deps.store.upsert('job', { id: `node-${self}`, kind: 'node', device: self, from: self, status: 'on', info: JSON.stringify(capacity), at: this.now() })
    await this.prune().catch(() => undefined)
  }

  /** The other brains that could take work, with their capacity. */
  async candidates(): Promise<PlaceCandidate[]> {
    const devices = (await this.deps.store.list('device')).filter((row) => !row.revoked && row.roles.includes('brain') && !this.isSelf(row.id))
    if (devices.length === 0) return []
    const nodes = await this.rows('node')
    const now = this.now()
    const out: PlaceCandidate[] = []
    for (const device of devices) {
      const node = nodes.find((row) => row.device === device.id)
      if (node === undefined) continue
      const capacity = parseCapacity(node.info)
      if (capacity === null) continue
      out.push({ id: device.id, name: device.name || capacity.name, kind: device.kind, up: now - node.at < NODE_FRESH_MS && this.deps.reachable(device.id), capacity })
    }
    return out
  }

  /** Where a job runs: another brain's id and name, or null for here. */
  async place(req: PlaceRequest): Promise<PlaceResult> {
    if (this.deps.selfId() === '') return { device: null, name: '', why: 'Devices is off' }
    const candidates = await this.candidates()
    if (candidates.length === 0 && (req.device ?? '').trim() === '') return { device: null, name: '', why: 'no other brain' }
    const selfRow = await this.selfRow()
    const selfKind = selfRow?.kind ?? this.deps.capacity().kind
    const selfNames = req.selfNames ?? [...new Set([selfRow?.name ?? '', this.deps.capacity().name, hostname()].filter((each) => each !== ''))]
    const result = choosePlacement({ ...req, selfNames }, candidates, selfKind, this.deps.mode())
    this.deps.log?.('Placement', { to: result.device === null ? 'here' : 'other', why: result.why })
    return result
  }

  /**
   * A message to one brain. `deadline` (a time, this brain's clock): when the receiver must have taken it by. It is
   * kept in the row, not in a timer, so the sender still takes the message back after a restart, and the receiver can
   * tell a message the sender has already taken back from one it may still run (MsgRow).
   */
  async send(to: string, op: JobOp, helper: string, extra: { text?: string; item?: string; info?: string; deadline?: number } = {}): Promise<string> {
    const self = this.deps.selfId()
    const row = await this.deps.store.upsert('job', {
      kind: 'msg',
      device: to,
      from: self,
      helper,
      op,
      text: extra.text ?? '',
      item: extra.item ?? '',
      info: extra.info ?? '',
      status: 'sent',
      at: this.now(),
      ...(extra.deadline === undefined ? {} : { deadline: extra.deadline }),
    } as Partial<JobRow>)
    return (row as { id: string }).id
  }

  /** That brain beat its node row recently: it is running (whatever our own link to it says). */
  async nodeFresh(id: string): Promise<boolean> {
    if (id === '') return false
    const node = (await this.rows('node')).find((row) => row.device === id)
    return node !== undefined && this.now() - node.at < NODE_FRESH_MS
  }

  /** The messages this brain sent that are still for another brain to act on, or were refused as too late. */
  async sentBySelf(op: JobOp, helper: string): Promise<MsgRow[]> {
    return (await this.rows('msg')).filter((row) => row.op === op && row.helper === helper && this.isSelf(row.from) && !this.isSelf(row.device)) as MsgRow[]
  }

  /**
   * May the main chat be answered on that brain: our link to it works, its node row is fresh, it can run an account,
   * and it answers a message another brain stored (mainPost) instead of writing it twice.
   */
  async mainReady(id: string): Promise<boolean> {
    if (!this.up(id)) return false
    const node = (await this.rows('node')).find((row) => row.device === id)
    if (node === undefined || this.now() - node.at >= NODE_FRESH_MS) return false
    const capacity = parseCapacity(node.info)
    if (capacity === null || capacity.mainPost !== true) return false
    // The brain must be able to run the account the main chat is set to now (11 Dec 2026): a server with no plan
    // login must not hold the main chat while the computer that has the login is right there.
    const wanted = this.deps.mainAccount?.() ?? ''
    if (wanted === '') return capacity.accounts.length > 0
    return capacity.accounts.includes(wanted)
  }

  /** Handles the messages waiting for this brain, oldest first. */
  scan(): Promise<void> {
    if (this.scanning !== null) {
      this.rescan = true
      return this.scanning
    }
    const run = async (): Promise<void> => {
      do {
        this.rescan = false
        if (this.deps.selfId() === '') return
        const waiting = (await this.rows('msg'))
          .filter((row) => row.status === 'sent' && this.isSelf(row.device) && !this.handling.has(row.id))
          .sort((a, b) => a.at - b.at || a.createdAt - b.createdAt)
        for (const row of waiting) {
          this.handling.add(row.id)
          try {
            const done = await this.deps.handle(row)
            if (!done) this.scanSoon()
            if (done) await this.deps.store.upsert('job', { id: row.id, status: 'done', at: this.now() })
          } catch (error) {
            this.deps.log?.('Offload message failed', { op: row.op, message: error instanceof Error ? error.message : String(error) })
            await this.deps.store.upsert('job', { id: row.id, status: 'done', at: this.now() }).catch(() => undefined)
          } finally {
            this.handling.delete(row.id)
          }
        }
      } while (this.rescan)
    }
    this.scanning = run().catch(() => undefined).finally(() => {
      this.scanning = null
    })
    return this.scanning
  }

  /** Something is still waiting to be handled: look again shortly, once (only while there is such a message). */
  private scanSoon(): void {
    if (this.retryTimer !== null || this.offChange === null) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.scan()
    }, this.deps.retryScanMs ?? RETRY_SCAN_MS)
    this.retryTimer.unref?.()
  }

  /** The brain holding a helper's job lease now (any status), or '' when it has none. */
  async leaseHolder(helperId: string): Promise<{ device: string; running: boolean }> {
    const lease = await this.deps.store.get('turn_lease', `job-${helperId}`)
    if (lease === null) return { device: '', running: false }
    return { device: lease.brainId, running: lease.status === 'running' || lease.status === 'interrupted' }
  }

  nameOf(id: string, devices: DeviceRow[]): string {
    return devices.find((row) => row.id === id)?.name ?? ''
  }

  async deviceName(id: string): Promise<string> {
    return this.nameOf(id, await this.deps.store.list('device'))
  }

  // ---- project chats ------------------------------------------------------------------------------------------

  /** Who runs a chat: `device` runs it, `from` placed it. Null: nobody else (it runs where it is used). */
  async chatOwner(chat: string): Promise<{ device: string; from: string } | null> {
    if (chat === MAIN_CHAT) return null
    const row = await this.deps.store.get('job', `chat-${chat}`)
    if (row === null || row.kind !== 'claim' || row.device === '') return null
    return { device: row.device, from: row.from }
  }

  /** `info`: what the chat carries from this brain, as JSON ({ shell }: this computer's commands-and-files choice). */
  async placeChat(chat: string, device: string, info = ''): Promise<void> {
    await this.deps.store.upsert('job', { id: `chat-${chat}`, kind: 'claim', device, from: this.deps.selfId(), helper: chat, op: 'chat', status: 'on', info, at: this.now() })
  }

  /** A project chat another brain placed here: the commands-and-files choice it carries, or undefined. */
  async placedChatShell(chat: string): Promise<'always' | 'ask' | 'never' | undefined> {
    const row = await this.deps.store.get('job', `chat-${chat}`)
    if (row === null || row.kind !== 'claim' || !this.isSelf(row.device) || row.from === '' || this.isSelf(row.from)) return undefined
    try {
      const shell = (JSON.parse(row.info) as { shell?: unknown }).shell
      return shell === 'always' || shell === 'ask' || shell === 'never' ? shell : undefined
    } catch {
      return undefined
    }
  }

  /**
   * A message going into `chat` from this brain: the brain it should go to instead, or null to run it here.
   * A project chat placed on another brain gets its messages there; the main chat, written to from a project chat
   * that runs here for another brain, gets them back on the brain that placed it.
   */
  async routeChat(chat: string, fromChat?: string): Promise<string | null> {
    if (this.deps.selfId() === '') return null
    if (chat === MAIN_CHAT) {
      if (fromChat === undefined || fromChat === MAIN_CHAT) return null
      const owner = await this.chatOwner(fromChat)
      if (owner === null || !this.isSelf(owner.device) || owner.from === '' || this.isSelf(owner.from)) return null
      return owner.from
    }
    const owner = await this.chatOwner(chat)
    if (owner === null || this.isSelf(owner.device)) return null
    return this.up(owner.device) ? owner.device : null
  }

  // ---- routines -----------------------------------------------------------------------------------------------

  /**
   * Whether this brain runs one due slot of a routine (every brain holds the same routines). The preferred brain
   * (placement of the routine's prompt from here) claims at once; any other brain waits ROUTINE_GRACE_MS for a
   * claim and then claims itself, so a slot is never lost when the preferred one is down. The newest claim wins;
   * a claim is read again after a short settle so two brains that claimed together agree.
   */
  async claimRoutine(triggerId: string, slot: string, req: PlaceRequest): Promise<boolean> {
    return (await this.claimSlot(triggerId, slot, req)) !== null
  }

  /**
   * The authoritative claim on one slot of a routine (every brain holds the same routines). There is no vote and no
   * wait for replication: the slot has one authority, its HOME brain (where placement puts the routine, or the brain
   * it is pinned to), and only the authority writes the claim. Another brain stands in only when every brain ahead of
   * it in the order has been silent for SLOT_STANDIN_MS (the lease ran out). The claim carries a fencing token (rises
   * with every claim of the slot) and a key (routine id + slot) that goes into the run, so what the run does outside
   * can be deduped. `verify` is asked right before the run starts. Null: this brain does not run the slot.
   */
  async claimSlot(triggerId: string, slot: string, req: PlaceRequest): Promise<SlotClaim | null> {
    const self = this.deps.selfId()
    const key = `${triggerId}@${slot}`
    const id = `routine-${key}`
    const holds = (fence: number): SlotClaim => ({
      key,
      fence,
      verify: async () => {
        const row = await this.deps.store.get('job', id)
        return row !== null && this.isSelf(row.device) && fenceOf(row) === fence
      },
    })
    if (self === '') return { key, fence: 1, verify: async () => true }
    const { order, nodes } = await this.slotOrder(req)
    if (order.length <= 1) return { key, fence: 1, verify: async () => true }

    const existing = await this.deps.store.get('job', id)
    const claimed = existing !== null && existing.device !== ''
    // Someone holds it. This brain holds it only if the claim is its own.
    if (claimed && !this.isSelf(existing.device)) return null
    if (claimed) return holds(fenceOf(existing))

    // The brains ahead of this one: while any of them was heard from within the lease, the slot is theirs.
    const now = this.now()
    for (const other of order.slice(0, order.findIndex((each) => this.isSelf(each)))) {
      const beat = nodes.find((row) => row.device === other)?.at
      const since = beat ?? this.routineWait.get(`absent-${other}`) ?? now
      if (beat === undefined) this.routineWait.set(`absent-${other}`, since)
      else this.routineWait.delete(`absent-${other}`)
      if (now - since < SLOT_STANDIN_MS) return null
    }
    const fence = (existing === null ? 0 : fenceOf(existing)) + 1
    await this.deps.store.upsert('job', { id, kind: 'claim', device: self, from: self, helper: key, op: 'routine', status: 'on', info: JSON.stringify({ fence }), at: now })
    return holds(fence)
  }

  /**
   * The brains in the order they hold a routine slot: its home brain first (the one placement picks as if every brain
   * were up, or the one it is pinned to), then the rest, servers before computers, then by priority and id.
   */
  private async slotOrder(req: PlaceRequest): Promise<{ order: string[]; nodes: JobRow[] }> {
    const self = this.deps.selfId()
    const devices = (await this.deps.store.list('device')).filter((row) => !row.revoked && row.roles.includes('brain'))
    const nodes = await this.rows('node')
    const selfRow = devices.find((row) => this.isSelf(row.id)) ?? null
    const selfKind = selfRow?.kind ?? this.deps.capacity().kind
    const selfNames = [...new Set([selfRow?.name ?? '', this.deps.capacity().name, hostname()].filter((each) => each !== ''))]
    // Placement as if every brain were up and free: the home of a slot must not move when a brain blinks.
    const forced = (await this.candidates()).map((each) => ({ ...each, up: true, capacity: { ...each.capacity, cap: Math.max(1, each.capacity.cap), active: 0, accounts: [...new Set([...each.capacity.accounts, req.account])] } }))
    const placed = choosePlacement({ ...req, selfNames }, forced, selfKind, this.deps.mode())
    const home = placed.device ?? self
    const rank = (id: string): [number, number, string] => {
      const row = id === self ? selfRow : (devices.find((each) => each.id === id) ?? null)
      const kind = row?.kind ?? (id === self ? selfKind : 'desktop')
      return [kind === 'server' ? 0 : 1, row?.priority ?? 0, id]
    }
    const ids = [...new Set([self, ...devices.map((row) => row.id)])].filter((id) => id !== home)
    ids.sort((a, b) => {
      const [ka, pa, ia] = rank(a)
      const [kb, pb, ib] = rank(b)
      return ka - kb || pa - pb || ia.localeCompare(ib)
    })
    return { order: [home, ...ids], nodes }
  }

  // ---- inside ---------------------------------------------------------------------------------------------------

  private async selfRow(): Promise<DeviceRow | null> {
    const self = this.deps.selfId()
    return self === '' ? null : this.deps.store.get('device', self)
  }

  private async rows(kind: JobRow['kind']): Promise<JobRow[]> {
    const store = this.deps.store
    const rows = store.listWhere !== undefined ? await store.listWhere('job', { kind }) : (await store.list('job')).filter((row) => row.kind === kind)
    return rows
  }

  /** Messages handled a day ago are removed by the brain that received them. */
  private async prune(): Promise<void> {
    const cutoff = this.now() - KEEP_DONE_MS
    for (const row of await this.rows('msg')) {
      if (row.status === 'done' && row.at < cutoff && this.isSelf(row.device)) await this.deps.store.remove('job', row.id)
    }
  }
}

/**
 * A `msg` row as newer brains write it: `deadline` is when the receiver must have taken it by (sender's clock, which
 * every brain corrects to the same time). Older brains never write it; a row without it is read as it always was.
 */
export type MsgRow = JobRow & { deadline?: number }

export function deadlineOf(row: JobRow): number | null {
  const deadline = (row as MsgRow).deadline
  return typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : null
}

/** The fencing token of a claim row (0 for a claim written before tokens existed). */
export function fenceOf(row: { info: string }): number {
  try {
    const fence = (JSON.parse(row.info) as { fence?: unknown }).fence
    return typeof fence === 'number' && Number.isFinite(fence) ? fence : 0
  } catch {
    return 0
  }
}

export function parseCapacity(info: string): NodeCapacity | null {
  try {
    const raw = JSON.parse(info) as Record<string, unknown>
    if (typeof raw !== 'object' || raw === null) return null
    const accounts = Array.isArray(raw['accounts']) ? raw['accounts'].filter((each): each is string => typeof each === 'string') : []
    const number = (key: string, fallback: number): number => (typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : fallback)
    return {
      name: typeof raw['name'] === 'string' ? raw['name'] : '',
      kind: typeof raw['kind'] === 'string' ? raw['kind'] : 'desktop',
      accounts,
      cap: number('cap', 0),
      active: number('active', 0),
      browser: raw['browser'] === true,
      mainPost: raw['mainPost'] === true,
      givenHelpers: raw['givenHelpers'] === true,
    }
  } catch {
    return null
  }
}

/** A run failed because its AI is not signed in or its key was refused here: another brain may still run it. */
export const CANNOT_RUN_HERE =
  /not signed in|sign ?in again|log ?in|logged out|oauth session expired|could not be refreshed|not authenticated|authentication failed|failed to authenticate|invalid api key|unauthori[sz]ed|\b401\b|has no api key|cannot run on a plan/i
