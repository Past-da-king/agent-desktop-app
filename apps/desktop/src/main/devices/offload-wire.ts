/**
 * Offload wired into a running app (docs/devices-protocol.md s12): one place for the desktop app and the headless
 * node. It makes the Offload (runtime/offload.ts), gives the helper manager its link, answers the messages other
 * brains send here, and wraps the chat runner so a project chat placed on another brain behaves here as if it ran
 * here (sending, stopping, its running state).
 *
 * Off (no effect at all) while Devices is off, and while no other brain beats a node row.
 */
import type { CliId } from '../runtime/cli-agent'
import { MAIN_CHAT, NO_LIMIT_CAP, accountsOf, compareDeviceOrder, mainPickOf, resolvePick, type AiAccount, type Attachment, type ChatEvent, type ChatItem, type ChatRunInfo, type DataChange, type JobRow, type ProjectRow, type RunState, type Settings, type TriggerRow, type TurnLeaseRow } from '@agent/core'

import { brainFor, isBrain, type ProviderFactory } from '../runtime/brains'
import type { HelperManager, OffloadLink } from '../runtime/helpers'
import { prepareMessage } from '../runtime/attachment-text'
import { Offload, TAKE_BACK_MS, deadlineOf, type MsgRow, type NodeCapacity, type PlaceResult, type SlotClaim } from '../runtime/offload'
import type { MainRoute } from '../runtime/runner'
import { isOwnMessage } from '../../shared/sender'
import type { ChatVia } from '../tools/projects'
import { devicesState, ownBrainIds } from './sync'
import { appNow } from '../clock/app-clock'

/**
 * One main node, by kind (9 Dec 2026, his rule): a server first, because it never goes out; with no server, the PC; a
 * phone only when it is all there is. The first kind with a brain that can answer holds the main chat, and the others
 * talk to it. Between brains of the same kind (two PCs), the rule below decides.
 *
 * The main chat stays with the brain that answered it last while that brain is reachable and the talk is recent, so
 * a conversation is never split between two brains; after a quiet spell it goes to the first ready brain in the
 * answer order. Every brain answers the same question the same way from the same synced rows.
 */
export const MAIN_STICKY_MS = 20 * 60_000
/** A main-chat message the holder has not taken in this long is answered here instead (it went away). */
export const MAIN_TAKE_BACK_MS = 20_000
/**
 * The sender waits this much past a message's deadline before taking it back: a holder that took it just in time has
 * its "done" on the way, and taking it back then would answer it twice.
 */
const TAKE_BACK_GRACE_MS = 3_000
/** A holder that let a message go untaken is passed over for this long. */
const MAIN_PASS_OVER_MS = 2 * 60_000
/**
 * A message of his that a running turn has held this long without handing it over: that turn is stuck. A turn that
 * works reaches its next step (and takes the message there) in seconds or a few minutes; one that has not for ten is
 * hung on something (6 Dec 2026: a PC turn ran 14:14 to 23:16 with its heartbeat beating, and three messages waited
 * 7 to 9 hours behind it, because the beating lease kept that PC the holder).
 */
export const MAIN_STUCK_MS = 10 * 60_000
/** A brain whose turn sat on a message of his gets no new main-chat messages for this long (or until that turn ends). */
const MAIN_STUCK_PASS_MS = 30 * 60_000
/** How often a brain looks over the main-chat messages it sent: a deadline passed, or one stuck behind a turn. */
export const MAIN_SWEEP_MS = 10_000
/** A message this old that was never taken is left alone: answered now, out of nowhere, it helps nobody. */
const MAIN_TAKE_BACK_MAX_AGE_MS = 12 * 3_600_000

/** A brain's place in the main-node order by its kind: server, then PC, then phone (lower answers first). */
export function mainRank(kind: string): number {
  return kind === 'server' ? 0 : kind === 'phone' ? 2 : 1
}

/** Who answers the main chat: the brain id, or '' for nobody known (answer here). Pure, for tests. */
export function pickMainHolder(input: {
  lastLease: { brainId: string; at: number } | null
  now: number
  order: string[]
  isSelf: (id: string) => boolean
  ready: (id: string) => boolean
  /** Brains passed over for now (a message went untaken there, or a turn there sat on one): others first. */
  avoid?: (id: string) => boolean
  /** The brain's kind as a rank (mainRank): the lowest rank that can answer holds the main chat. */
  rank?: (id: string) => number
}): string {
  const avoid = input.avoid ?? (() => false)
  const can = (id: string): boolean => input.isSelf(id) || input.ready(id)
  const rank = input.rank ?? (() => 0)
  const open = input.order.filter((id) => !avoid(id) && can(id))
  const best = Math.min(...open.map(rank))
  const first = open.filter((id) => rank(id) === best)
  const last = input.lastLease
  if (last !== null && last.brainId !== '' && input.now - last.at < MAIN_STICKY_MS && first.includes(last.brainId)) return last.brainId
  for (const id of first) return id
  // Every brain that could answer is passed over: the answer order as it is (a stuck brain is still better than none).
  for (const id of input.order) if (can(id)) return id
  return ''
}

/** How long an AI account that failed to sign in here is left out of this brain's offer. */
const CANNOT_RUN_MS = 6 * 3_600_000
const CANNOT_KEY = 'offload_cannot_run'

type ReplicaStore = ConstructorParameters<typeof Offload>[0]['store'] & {
  deviceId: string
  localValue(key: string): string | null
  setLocalValue(key: string, value: string): void
}

export interface OffloadRunner {
  send(text: string, attachments?: unknown[], chat?: string, origin?: never): Promise<void>
  /**
   * A main-chat message another brain stored: answer that row (runtime/runner.ts). True once taken (its turn's lease is
   * stored, or it waits in the running turn); false when this brain cannot take it now (quitting).
   */
  runPosted?(chat: string, rowId: string, text: string, attachments?: Attachment[], from?: string): Promise<boolean>
  /** Is this message of his waiting in the chat's running turn, not yet handed over? */
  holdsWaiting?(chat: string, itemId: string): boolean
  /** Take a waiting message of his out of the chat's running turn (another brain answers it). */
  withdraw?(chat: string, itemId: string): boolean
  receive(chat: string, text: string, via: ChatVia): Promise<void>
  /** A card of a chat this brain runs, decided or answered on another device (runtime/runner.ts cardFromElsewhere). */
  cardFromElsewhere?(op: 'decide' | 'answer', item: string, value: string, by: string): Promise<void>
  stop(chat?: string): void
  state(chat?: string): RunState
}

export interface OffloadWireDeps {
  store: ReplicaStore
  helpers: HelperManager
  settings: { get(): Settings }
  secrets: { get(name: string): string | null }
  providerFactory: ProviderFactory
  /** Whether this build runs plans, and which ones are signed in here. */
  cli: { signedIn(cli: CliId, account?: string): boolean; onSignInChange?: ((cli: CliId, usable: boolean, account?: string) => void) | null } | null
  /** The chat runner, once made. */
  runner: () => OffloadRunner | null
  kind: 'desktop' | 'server'
  name: () => string
  browser: () => boolean
  /** A chat event for the window (a placed project chat started or finished elsewhere). */
  emitChat?: (event: ChatEvent) => void
  /** A question or approval from a helper running on another brain for this one: tell the person here. */
  needsYou?: (itemId: string, title: string, body: string) => void
  log?: (line: string, detail?: Record<string, unknown>) => void
}

export interface OffloadWire {
  offload: Offload
  link: OffloadLink
  /** A message for `chat` sent on another brain instead of here. True when it went there. */
  forward(chat: string, text: string, via: ChatVia | null): Promise<boolean>
  /** Where a new project chat runs (project_chat_start). */
  placeChat(chat: string, project: ProjectRow, brief: string, device?: string): Promise<PlaceResult | null>
  /** Whether this brain runs a due routine slot. */
  /** The authoritative claim on one slot of a routine: null/false stands down, else the claim (key, fence, verify). */
  claimRoutine(trigger: TriggerRow, slotKey: string): Promise<SlotClaim | null>
  /** Whether this brain runs a day's End of day memory pass (the person's own computer first). */
  claimDaily(day: string): Promise<boolean>
  /** The chat runner as the window and other devices use it: placed chats go to their brain. */
  wrapRunner<T extends object>(runner: T): T
  /** A chat's state with what runs on other brains for it. */
  state(local: RunState, chat: string): RunState
  /** A project chat another computer placed here: that computer's commands-and-files choice, or undefined. */
  shellFor(chat: string): 'always' | 'ask' | 'never' | undefined
  stop(): void
}

/**
 * Whether another brain counts as up for placing work: our replication link to it is good, OR it is connected to us
 * now. A server that can only dial out (userspace VPN, loopback listener) never has a link from this side, yet it
 * replicates the job rows through its own link to us, so it can take work.
 */
export function brainReachable(links: Array<{ peer: string; ok: boolean }>, isConnected: (id: string) => boolean, id: string): boolean {
  return links.some((link) => link.peer === id && link.ok) || isConnected(id)
}

export interface MainRouteDeps {
  store: Pick<ReplicaStore, 'get' | 'upsert' | 'list'> & { listWhere?: ReplicaStore['listWhere'] }
  offload: Pick<Offload, 'mainReady' | 'send' | 'sentBySelf'>
  selfId: () => string
  isSelf: (id: string) => boolean
  now: () => number
  runner: () => Pick<OffloadRunner, 'runPosted' | 'holdsWaiting' | 'withdraw'> | null
  /** This brain's name, told to the holder beside his files (they are on this computer). */
  selfName?: () => string
  onSent?: (to: string) => void
  onTakeBack?: () => void
  log?: (line: string, detail?: Record<string, unknown>) => void
  takeBackMs?: number
  graceMs?: number
  stuckMs?: number
  /** How often the sent messages are looked over; 0: never by itself (tests call sweep). */
  sweepMs?: number
}

/** What a main-chat post carries besides its text: his files (paths on the sender) and the sender's name. */
interface PostFiles {
  attachments: Attachment[]
  from: string
}

function postFiles(info: string): PostFiles {
  if (info === '' || !info.startsWith('{')) return { attachments: [], from: '' }
  try {
    const raw = JSON.parse(info) as { attachments?: unknown; from?: unknown }
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments.filter((each): each is Attachment => typeof each === 'object' && each !== null && typeof (each as Attachment).path === 'string' && typeof (each as Attachment).name === 'string')
      : []
    return { attachments, from: typeof raw.from === 'string' ? raw.from : '' }
  } catch {
    return { attachments: [], from: '' }
  }
}

function metaOf(row: { meta?: unknown }): Record<string, unknown> {
  if (typeof row.meta !== 'string') return {}
  try {
    const value = JSON.parse(row.meta) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Since when a message of his has waited inside a running turn without being handed to it, or null when it is not
 * waiting: queued for the running turn and not yet delivered (runner.ts handToRun; `route: 'join'` on rows written
 * before 8 Dec 2026), counted from when it was last moved to a brain.
 */
export function waitingSince(row: Pick<ChatItem, 'kind' | 'meta' | 'createdAt'>): number | null {
  if (row.kind !== 'user') return null
  const meta = metaOf(row)
  if ((meta['queued'] !== true && meta['route'] !== 'join') || meta['delivered'] !== false) return null
  const taken = typeof meta['takenAt'] === 'number' ? meta['takenAt'] : 0
  return Math.max(row.createdAt, taken)
}

/**
 * The main chat's one holder: which brain answers it (holder), how a message of his stored here goes to that brain
 * (post: the row id, with a deadline kept in the row, so it is taken back and answered here when the holder does not
 * take it in time, even across a restart), the lease watch that keeps who answered him last (noteLease, fed every
 * main-chat turn lease any brain writes), and the sweep that takes a message back from a turn that sits on it.
 */
export function makeMainRoute(deps: MainRouteDeps): {
  holder(): Promise<string | null>
  post(to: string, rowId: string, text: string, attachments?: Attachment[]): Promise<void>
  noteLease(lease: TurnLeaseRow): void
  /** A main-chat row changed: a message of his taken back from this brain leaves its waiting list here. */
  noteRow(row: ChatItem): void
  sweep(): Promise<void>
  stop(): void
} {
  const { store, offload, selfId, isSelf, now } = deps
  const takeBackMs = deps.takeBackMs ?? MAIN_TAKE_BACK_MS
  const graceMs = deps.graceMs ?? TAKE_BACK_GRACE_MS
  const stuckMs = deps.stuckMs ?? MAIN_STUCK_MS
  let lastMain: { brainId: string; at: number } | null = null
  const passedOver = new Map<string, number>()
  /** Brains passed over because a turn there sat on a message: let go as soon as that turn ends. */
  const stuckBrains = new Set<string>()
  /** Lease id -> whether that turn answers a message of his (only those move the main chat to another brain). */
  const ownTurn = new Map<string, boolean>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const taking = new Set<string>()
  let stopped = false

  const moveTo = (brainId: string, at: number): void => {
    if (lastMain !== null && at < lastMain.at) return
    lastMain = { brainId, at }
  }
  const noteLease = (lease: TurnLeaseRow): void => {
    if (lease.kind !== 'turn' || lease.chatId !== MAIN_CHAT || lease.brainId === '') return
    if (lease.status !== 'running' && stuckBrains.delete(lease.brainId)) passedOver.delete(lease.brainId)
    const at = Math.max(lease.heartbeatAt || 0, lease.startedAt || 0)
    if (lastMain !== null && at < lastMain.at) return
    // The same brain answering on: only fresher.
    if (lastMain !== null && lastMain.brainId === lease.brainId) {
      moveTo(lease.brainId, at)
      return
    }
    // Another brain: only a turn that answers a message of his moves the main chat there. A helper's result, a routine,
    // a call's hand-off or a project's report runs where it lands, and must not pull his next message after it.
    const known = ownTurn.get(lease.id)
    if (known !== undefined) {
      if (known) moveTo(lease.brainId, at)
      return
    }
    if (lease.messageId === '') return
    void store
      .get('chat_item', lease.messageId)
      .then((row) => {
        // Not here yet: the lease's next heartbeat asks again.
        if (row === null) return
        const mine = isOwnMessage(row)
        if (ownTurn.size > 500) ownTurn.clear()
        ownTurn.set(lease.id, mine)
        if (mine) moveTo(lease.brainId, at)
      })
      .catch(() => undefined)
  }
  void (store.listWhere !== undefined ? store.listWhere('turn_lease', { newestFirst: true, limit: 300 }) : store.list('turn_lease'))
    .then((rows) => {
      for (const row of rows as TurnLeaseRow[]) noteLease(row)
    })
    .catch(() => undefined)
  const usable = (id: string): boolean => (passedOver.get(id) ?? 0) <= now()
  const holder = async (): Promise<string | null> => {
    if (selfId() === '') return null
    const brains = (await store.list('device')).filter((row) => !row.revoked && row.roles.includes('brain')).sort(compareDeviceOrder)
    const order = brains.map((row) => row.id)
    const last = lastMain as { brainId: string; at: number } | null
    if (last !== null && !order.includes(last.brainId)) order.push(last.brainId)
    const ready = new Map<string, boolean>()
    for (const id of order) {
      if (isSelf(id)) continue
      ready.set(id, await offload.mainReady(id).catch(() => false))
    }
    const kinds = new Map(brains.map((row) => [row.id, mainRank(row.kind)]))
    const picked = pickMainHolder({ lastLease: last, now: now(), order, isSelf, ready: (id) => ready.get(id) === true, avoid: (id) => !usable(id), rank: (id) => kinds.get(id) ?? 1 })
    return picked === '' || isSelf(picked) ? null : picked
  }

  const post = async (to: string, rowId: string, text: string, attachments: Attachment[] = []): Promise<void> => {
    const deadline = now() + takeBackMs
    const info = attachments.length === 0 ? '' : JSON.stringify({ attachments, from: deps.selfName?.() ?? '' })
    const id = await offload.send(to, 'post', MAIN_CHAT, { text, item: rowId, info, deadline })
    deps.onSent?.(to)
    deps.log?.('Main chat: sent to the brain holding it', { to, row: rowId })
    // Sooner than the sweep: looked at the moment the deadline (and the grace) has passed. The deadline in the row is
    // what counts; this timer is only the quick path, and the sweep finds the message again after a restart.
    const timer = setTimeout(() => {
      timers.delete(timer)
      void store
        .get('job', id)
        .then((row) => (row === null ? undefined : takeBack(row as MsgRow)))
        .catch(() => undefined)
    }, takeBackMs + graceMs)
    timer.unref?.()
    timers.add(timer)
  }

  /** A message the holder did not take in time (or refused as too late): answered here. */
  const takeBack = async (row: MsgRow): Promise<void> => {
    if (taking.has(row.id) || stopped) return
    const late = row.status === 'sent' && now() >= (deadlineOf(row) ?? row.at + takeBackMs) + graceMs
    const refused = row.status === 'done' && row.info === 'expired'
    if (!late && !refused) return
    taking.add(row.id)
    try {
      const fresh = (await store.get('job', row.id)) as MsgRow | null
      if (fresh === null || !((fresh.status === 'sent' && late) || (fresh.status === 'done' && fresh.info === 'expired'))) return
      if (now() - fresh.at > MAIN_TAKE_BACK_MAX_AGE_MS) {
        await store.upsert('job', { id: fresh.id, status: 'done', info: 'abandoned', at: now() })
        deps.log?.('Main chat: a message nobody took is too old to answer now', { to: fresh.device, row: fresh.item })
        return
      }
      const files = postFiles(fresh.info)
      await store.upsert('job', { id: fresh.id, status: 'done', info: 'taken back', at: now() })
      passedOver.set(fresh.device, now() + MAIN_PASS_OVER_MS)
      deps.onTakeBack?.()
      deps.log?.('Main chat: the holder did not take the message, answering here', { to: fresh.device, row: fresh.item })
      await patchRow(fresh.item, { answeredOn: selfId() })
      const runner = deps.runner()
      const ran = runner?.runPosted === undefined ? false : await runner.runPosted(MAIN_CHAT, fresh.item, fresh.text, files.attachments, files.from)
      if (ran === false) {
        // This brain is quitting (or has no runner yet): the message goes back to waiting, so the next start here
        // takes it back again, or the holder runs it once this brain has gone quiet (handleMainPost).
        await store.upsert('job', { id: fresh.id, status: 'sent', info: fresh.info, at: fresh.at })
      }
    } finally {
      taking.delete(row.id)
    }
  }

  const patchRow = async (rowId: string, patch: Record<string, unknown>): Promise<ChatItem | null> => {
    const row = await store.get('chat_item', rowId)
    if (row === null) return null
    return store.upsert('chat_item', { id: row.id, kind: row.kind, text: row.text, meta: JSON.stringify({ ...metaOf(row), ...patch }) })
  }

  /**
   * A message of his that a turn has held too long without taking it (that turn is stuck): the brain is passed over,
   * the message is taken out of that turn's waiting list (here, or there when it sees the row say so) and answered by
   * the brain that holds the main chat now.
   */
  const rescue = async (row: ChatItem, stuck: string, text: string, files: PostFiles): Promise<void> => {
    passedOver.set(stuck, now() + MAIN_STUCK_PASS_MS)
    stuckBrains.add(stuck)
    const to = await holder()
    // Stuck here, and no other brain can answer: it stays where it is (it is delivered when the turn moves on or ends).
    if (to === null && isSelf(stuck)) return
    if (isSelf(stuck) && deps.runner()?.withdraw?.(MAIN_CHAT, row.id) !== true) return
    // Not 'join' any more: no brain delivers it from its waiting list or its restore, and the sweep does not see it
    // again until its new brain holds it.
    await patchRow(row.id, { route: 'taken', queued: '', delivered: '', takenBack: stuck, takenAt: now(), answeredOn: to ?? selfId() })
    deps.log?.('Main chat: a turn sat on his message too long; answering it elsewhere', { stuck, to: to ?? 'here', row: row.id })
    if (to !== null) {
      await post(to, row.id, text, files.attachments)
      return
    }
    await deps.runner()?.runPosted?.(MAIN_CHAT, row.id, text, files.attachments, files.from)
  }

  const recentMessages = async (): Promise<ChatItem[]> => {
    const since = now() - MAIN_TAKE_BACK_MAX_AGE_MS
    const rows = store.listWhere !== undefined ? await store.listWhere('chat_item', { chat: MAIN_CHAT, kind: 'user', newestFirst: true, limit: 40 }) : (await store.list('chat_item')).filter((row) => row.kind === 'user')
    return rows.filter((row) => row.createdAt >= since)
  }

  let sweeping = false
  const sweep = async (): Promise<void> => {
    if (sweeping || stopped || selfId() === '') return
    sweeping = true
    try {
      const mine = await offload.sentBySelf('post', MAIN_CHAT)
      for (const row of mine) await takeBack(row).catch(() => undefined)
      for (const row of await recentMessages()) {
        const since = waitingSince(row)
        if (since === null || now() - since < stuckMs) continue
        const meta = metaOf(row)
        const runner = deps.runner()
        if (runner?.holdsWaiting?.(MAIN_CHAT, row.id) === true) {
          const self = selfId()
          const attachments = postFiles(JSON.stringify({ attachments: meta['attachments'] ?? [] })).attachments
          const prepared = await prepareMessage(row.text, attachments).catch(() => ({ text: row.text, images: [] }))
          await rescue(row, self, prepared.text, { attachments, from: deps.selfName?.() ?? '' })
          continue
        }
        // Sent from here to the brain that holds it now, and taken there (done), yet still not handed to its turn.
        const answeredOn = typeof meta['answeredOn'] === 'string' ? meta['answeredOn'] : ''
        const sent = mine.filter((job) => job.item === row.id && job.device === answeredOn && job.status === 'done' && job.info === '').sort((a, b) => b.at - a.at)[0]
        if (sent === undefined || isSelf(answeredOn)) continue
        await rescue(row, answeredOn, sent.text, postFiles(sent.info))
      }
    } catch {
      // Looked at again on the next sweep.
    } finally {
      sweeping = false
    }
  }

  const noteRow = (row: ChatItem): void => {
    if (row.kind !== 'user') return
    const meta = metaOf(row)
    const from = typeof meta['takenBack'] === 'string' ? meta['takenBack'] : ''
    if (from === '' || !isSelf(from) || meta['route'] !== 'taken') return
    if (deps.runner()?.withdraw?.(MAIN_CHAT, row.id) === true) deps.log?.('Main chat: a message this turn sat on is answered on another brain now', { row: row.id })
  }

  const sweepMs = deps.sweepMs ?? MAIN_SWEEP_MS
  const sweeper = sweepMs > 0 ? setInterval(() => void sweep(), sweepMs) : null
  sweeper?.unref?.()

  return {
    holder,
    post,
    noteLease,
    noteRow,
    sweep,
    stop: () => {
      stopped = true
      if (sweeper !== null) clearInterval(sweeper)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}

/** A decide/answer message for a chat's own card (not a helper's): who decided. Null: not one. */
export function chatCardInfo(info: string): { by: string } | null {
  try {
    const parsed = JSON.parse(info) as { card?: unknown; by?: unknown }
    if (parsed.card !== true) return null
    return { by: typeof parsed.by === 'string' && parsed.by !== '' ? parsed.by : 'another device' }
  } catch {
    return null
  }
}

/**
 * A main-chat message another brain stored and sent here: answer that row. Null: not one. The promise is true once
 * it is taken (its turn's lease is stored, or it waits in the running turn), so the message is marked done only then;
 * false leaves it 'sent' (no runner yet, or this brain is quitting) for a later scan or the sender's take-back.
 */
export function handleMainPost(
  msg: JobRow,
  runner: Pick<OffloadRunner, 'runPosted'> | null,
  log?: MainRouteDeps['log'],
  late?: {
    now: () => number
    /** The sender is still running: it takes a message back itself once its deadline has passed. */
    senderUp: (id: string) => Promise<boolean>
    /** Say in the row that it came too late, so the sender takes it back at once. */
    refuse: (id: string) => Promise<void>
  },
): Promise<boolean> | null {
  if (msg.op !== 'post' || msg.helper !== MAIN_CHAT || msg.item === '') return null
  if (runner === null || runner.runPosted === undefined) return Promise.resolve(false)
  const runPosted = runner.runPosted.bind(runner)
  return (async () => {
    const deadline = deadlineOf(msg)
    if (deadline !== null && late !== undefined && late.now() > deadline && (await late.senderUp(msg.from))) {
      // Past its deadline the sender answers it itself; run here too and he gets two answers. A sender that has gone
      // quiet cannot, so then it is answered here after all.
      log?.('Main chat: a message arrived after its deadline; its sender answers it', { from: msg.from, row: msg.item })
      await late.refuse(msg.id)
      return true
    }
    log?.('Main chat: answering a message sent on another device', { from: msg.from, row: msg.item })
    const files = postFiles(msg.info)
    const taken = await runPosted(MAIN_CHAT, msg.item, msg.text, files.attachments, files.from)
    return taken !== false
  })()
}

/** A turn's end older than this, first seen now (an old row arriving), is not news: nothing is said. */
const FINISH_RECENT_MS = 10 * 60_000

/**
 * Whether an ended turn lease of another brain is said here as run_finished: once per lease and end, when it was
 * showing as running here or ended recently, and never while this brain runs that chat itself. Pure, for tests.
 */
export function tellTurnEnd(input: { lease: TurnLeaseRow; had: boolean; told: Set<string>; now: number; runningHere: boolean }): boolean {
  const { lease, told } = input
  const key = `${lease.id}:${lease.status}`
  if (told.has(key)) return false
  if (!input.had && input.now - Math.max(lease.heartbeatAt || 0, lease.startedAt || 0) > FINISH_RECENT_MS) return false
  if (input.runningHere) return false
  if (told.size > 500) told.clear()
  told.add(key)
  return true
}

export function startOffload(deps: OffloadWireDeps): OffloadWire {
  const { store, helpers, settings } = deps
  const now = (): number => appNow()
  const selfId = (): string => devicesState.sync?.selfId() ?? ''
  const isSelf = (id: string): boolean => id !== '' && (id === selfId() || ownBrainIds(store).includes(id))
  const reachable = (id: string): boolean => {
    const sync = devicesState.sync
    return sync !== null && brainReachable(sync.replicator.status(), (each) => sync.isConnected(each), id)
  }

  const cannot = new Map<string, number>()
  try {
    const saved = JSON.parse(store.localValue(CANNOT_KEY) ?? '{}') as Record<string, unknown>
    for (const [account, until] of Object.entries(saved)) if (typeof until === 'number' && until > now()) cannot.set(account, until)
  } catch {
    // Nothing remembered.
  }
  let offloadRef: Offload | null = null
  // A login found dead or working again is told to the other devices at once, and a plan that works again is not held
  // back by an old failure (the six hours a failed helper rests an account for).
  if (deps.cli !== null && deps.cli.onSignInChange !== undefined) {
    deps.cli.onSignInChange = (cli, usable) => {
      if (usable) {
        for (const account of accountsOf(settings.get())) if (account.kind === cli) cannot.delete(account.id)
        store.setLocalValue(CANNOT_KEY, JSON.stringify(Object.fromEntries(cannot)))
      }
      void offloadRef?.beat().catch(() => undefined)
    }
  }
  const canRun = (account: AiAccount): boolean => {
    if ((cannot.get(account.id) ?? 0) > now()) return false
    if (account.kind !== 'api') return deps.cli !== null && deps.cli.signedIn(account.kind, account.id)
    return isBrain(brainFor({ settings, secrets: deps.secrets, providerFactory: deps.providerFactory, hasCli: deps.cli !== null }, { account: account.id, model: '' }))
  }
  const capacity = (): NodeCapacity => {
    // Settings > Devices > Run for your other devices: no limit (the default), none, or at most a number.
    const limit = settings.get().devicesJobLimit
    return {
      name: deps.name(),
      kind: deps.kind,
      accounts: accountsOf(settings.get()).filter(canRun).map((account) => account.id),
      cap: limit < 0 ? 0 : limit === 0 ? NO_LIMIT_CAP : Math.min(NO_LIMIT_CAP, limit),
      active: helpers.activeCount(),
      browser: deps.browser(),
      mainPost: true,
      givenHelpers: true,
    }
  }

  // Project chats that run on another brain for this one, and whether a turn runs there now (their turn leases).
  const runningThere = new Set<string>()
  const placedChats = new Set<string>()
  /** Placed chats whose first turn has not shown its lease here yet, and since when (they count as running). */
  const starting = new Map<string, number>()
  const START_GRACE_MS = 60_000

  const handle = async (msg: JobRow): Promise<boolean> => {
    const mainPost = handleMainPost(msg, deps.runner(), deps.log, {
      now,
      senderUp: (id) => offload.nodeFresh(id),
      refuse: async (id) => {
        await store.upsert('job', { id, info: 'expired' })
      },
    })
    if (mainPost !== null) return mainPost
    if (msg.op === 'post') {
      const runner = deps.runner()
      if (runner === null) return false
      // Its commands-and-files choice is known before its turn builds any tools.
      await learnChatShell(msg.helper)
      let via: ChatVia | null = null
      try {
        via = msg.info === '' ? null : (JSON.parse(msg.info) as ChatVia)
      } catch {
        via = null
      }
      if (via === null) void runner.send(msg.text, [], msg.helper).catch(() => undefined)
      else void runner.receive(msg.helper, msg.text, via).catch(() => undefined)
      return true
    }
    if (msg.op === 'chatstop') {
      deps.runner()?.stop(msg.helper)
      return true
    }
    // A card of a chat running here, decided or answered on another device (a helper's card goes to helpers below).
    const card = (msg.op === 'decide' || msg.op === 'answer') && msg.item !== '' ? chatCardInfo(msg.info) : null
    if (card !== null) {
      const runner = deps.runner()
      if (runner?.cardFromElsewhere === undefined) return false
      deps.log?.('Card decided on another device, going on here', { from: msg.from, chat: msg.helper, item: msg.item })
      await runner.cardFromElsewhere(msg.op as 'decide' | 'answer', msg.item, msg.text, card.by)
      return true
    }
    return helpers.onRemote(msg)
  }

  const offload: Offload = new Offload({
    store,
    selfId,
    isSelf,
    reachable,
    capacity,
    mode: () => settings.get().helpersRunOn || 'best',
    // One sign-in, every linked device: the main chat stays with a brain that can run the account it is set to.
    mainAccount: () => mainPickOf(settings.get(), 'main').account,
    handle,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })

  const link: OffloadLink = {
    selfId,
    isSelf,
    up: (id) => offload.up(id),
    place: (req) => offload.place(req),
    send: (to, op, helper, extra) => offload.send(to, op, helper, extra).then(() => undefined),
    leaseHolder: (id) => offload.leaseHolder(id),
    deviceName: (id) => offload.deviceName(id),
    cannotRun: (account, why) => {
      cannot.set(account, now() + CANNOT_RUN_MS)
      store.setLocalValue(CANNOT_KEY, JSON.stringify(Object.fromEntries(cannot)))
      deps.log?.('This brain cannot run an AI account for now', { account, why: why.slice(0, 120) })
      void offload.beat().catch(() => undefined)
    },
  }
  offloadRef = offload
  helpers.setOffload(link)

  // Project chats other computers placed here, with the commands-and-files choice each carries (read when a turn
  // builds its tools, so kept here as rows arrive).
  const chatShells = new Map<string, 'always' | 'ask' | 'never'>()
  const learnChatShell = (chat: string): Promise<void> =>
    offload
      .placedChatShell(chat)
      .then((shell) => {
        if (shell === undefined) chatShells.delete(chat)
        else chatShells.set(chat, shell)
      })
      .catch(() => undefined)
  void store
    .list('job')
    .then((rows) => {
      for (const row of rows) if (row.kind === 'claim' && row.op === 'chat') void learnChatShell(row.helper)
    })
    .catch(() => undefined)
  const offClaims = store.onChange((change: DataChange) => {
    if (change.entity !== 'job' || change.row === undefined) return
    const row = change.row as JobRow
    if (row.kind === 'claim' && row.op === 'chat') void learnChatShell(row.helper)
  })

  // ---- the main chat's one holder ----------------------------------------------------------------------------------
  let mainThere = ''
  const main = makeMainRoute({
    store,
    offload,
    selfId,
    isSelf,
    now,
    runner: () => deps.runner(),
    selfName: deps.name,
    onSent: (to) => {
      starting.set(MAIN_CHAT, now())
      mainThere = to
      deps.emitChat?.({ type: 'run_started' })
    },
    onTakeBack: () => void starting.delete(MAIN_CHAT),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  const noteMain = main.noteLease
  const mainHolder = main.holder
  const postMain = main.post
  /**
   * A card decided or answered here whose chat runs on another brain: that brain gets the decision, so the turn
   * waiting on the card goes on there (8 Dec 2026). The main chat: the brain running its turn now, else its holder.
   */
  const forwardCard = async (chat: string, op: 'decide' | 'answer', item: string, value: string, by: string): Promise<boolean> => {
    const to = chat === MAIN_CHAT ? (runningThere.has(MAIN_CHAT) && mainThere !== '' ? mainThere : await mainHolder()) : await offload.routeChat(chat)
    if (to === null || to === '' || isSelf(to)) return false
    await offload.send(to, op, chat, { text: value, item, info: JSON.stringify({ card: true, by }) })
    deps.log?.('Card decided here, sent to the brain running its chat', { to, chat, item })
    return true
  }
  // A message of his this brain's turn sat on, answered on another brain now: out of this turn's waiting list.
  const offTaken = store.onChange((change: DataChange) => {
    if (change.entity === 'chat_item' && change.row !== undefined) main.noteRow(change.row as ChatItem)
  })
  // The sweep also runs once soon after start: a message sent before a restart has its deadline in its row.
  const firstSweep = setTimeout(() => void main.sweep(), 15_000)
  firstSweep.unref?.()

  // A start nobody took is run here; a placed chat's turn shows as running here.
  const takeBack = setInterval(() => void helpers.takeBack(TAKE_BACK_MS).catch(() => 0), 10_000)
  takeBack.unref?.()
  /**
   * A turn that ended on another brain says so here once. The change log keeps one entry per row, so a lease that
   * began and ended between two pulls arrives here only as ended: "was it running here" alone missed that end, and the
   * window and his phone showed the chat working until something else happened (8 Dec 2026). Any recent end is said,
   * once per lease, unless this brain is running that chat itself (its own end says it then).
   */
  const toldEnds = new Set<string>()
  const leaseFinished = (lease: TurnLeaseRow, chat: string): void => {
    const had = runningThere.delete(chat)
    if (!tellTurnEnd({ lease, had, told: toldEnds, now: now(), runningHere: deps.runner()?.state(chat).running === true })) return
    deps.emitChat?.(chat === MAIN_CHAT ? { type: 'run_finished' } : { type: 'run_finished', chat })
  }
  const offLeases = store.onChange((change: DataChange) => {
    if (change.entity !== 'turn_lease' || change.row === undefined) return
    const lease = change.row as TurnLeaseRow
    if (lease.kind === 'turn' && lease.chatId === MAIN_CHAT) {
      noteMain(lease)
      if (isSelf(lease.brainId)) return
      // The main chat answered on another brain shows as working here too (and Stop reaches it).
      const running = lease.status === 'running'
      starting.delete(MAIN_CHAT)
      if (running && !runningThere.has(MAIN_CHAT)) {
        runningThere.add(MAIN_CHAT)
        mainThere = lease.brainId
        deps.emitChat?.({ type: 'run_started' })
      } else if (!running) {
        leaseFinished(lease, MAIN_CHAT)
      }
      return
    }
    if (lease.kind !== 'turn' || lease.chatId === MAIN_CHAT || isSelf(lease.brainId) || !placedChats.has(lease.chatId)) return
    const running = lease.status === 'running'
    starting.delete(lease.chatId)
    if (running && !runningThere.has(lease.chatId)) {
      runningThere.add(lease.chatId)
      deps.emitChat?.({ type: 'run_started', chat: lease.chatId })
    } else if (!running) {
      leaseFinished(lease, lease.chatId)
    }
  })
  // A card asked by a helper this brain placed elsewhere arrives by replication: the person hears it here.
  const told = new Set<string>()
  const offCards = store.onChange((change: DataChange) => {
    if (change.entity !== 'chat_item' || change.row === undefined) return
    const row = change.row as ChatItem
    if ((row.kind !== 'question' && row.kind !== 'approval') || told.has(row.id)) return
    let meta: Record<string, unknown> = {}
    try {
      meta = JSON.parse(row.meta) as Record<string, unknown>
    } catch {
      return
    }
    const helper = typeof meta['helper'] === 'string' ? meta['helper'] : ''
    const open = row.kind === 'question' ? (meta['answer'] ?? '') === '' : (meta['decision'] ?? '') === ''
    if (helper === '' || !open || !helpers.isPlacedElsewhere(helper)) return
    told.add(row.id)
    const chat = typeof meta['chat'] === 'string' && meta['chat'] !== '' ? meta['chat'] : undefined
    deps.emitChat?.({ type: 'needs_you', itemId: row.id, ...(chat === undefined ? {} : { chat }) })
    const by = typeof meta['by'] === 'string' && meta['by'] !== '' ? meta['by'] : 'A helper'
    deps.needsYou?.(row.id, row.kind === 'question' ? `${by} has a question` : `${by} needs your OK`, row.text.slice(0, 200))
  })
  offload.start()

  const forward = async (chat: string, text: string, via: ChatVia | null): Promise<boolean> => {
    const to = await offload.routeChat(chat, via?.from === 'project' ? via.chat : undefined)
    if (to === null) return false
    if (chat !== MAIN_CHAT) {
      placedChats.add(chat)
      starting.set(chat, now())
    }
    await offload.send(to, 'post', chat, { text, info: via === null ? '' : JSON.stringify(via) })
    return true
  }

  const startingNow = (chat: string): boolean => {
    const since = starting.get(chat)
    if (since === undefined) return false
    if (now() - since < START_GRACE_MS) return true
    starting.delete(chat)
    return false
  }
  const state = (local: RunState, chat: string): RunState => ((runningThere.has(chat) || startingNow(chat)) && !local.running ? { ...local, running: true } : local)

  return {
    offload,
    link,
    forward,
    placeChat: async (chat, project, brief, device) => {
      if (selfId() === '') return null
      const pick = resolvePick(settings.get(), project.ai, 'main')
      const placed = await offload.place({ text: brief, account: pick.account, ...(device === undefined ? {} : { device }), localFolder: (project.path ?? '') !== '' })
      if (placed.device !== null) {
        await offload.placeChat(chat, placed.device, JSON.stringify({ shell: settings.get().shell }))
        placedChats.add(chat)
      }
      return placed
    },
    claimRoutine: async (trigger, slotKey) => {
      const pick = resolvePick(settings.get(), undefined, 'main')
      return offload.claimSlot(trigger.id, slotKey, { text: `${trigger.name}\n${trigger.prompt}`, account: pick.account, ...(trigger.device === undefined || trigger.device === '' ? {} : { device: trigger.device }) })
    },
    // The pass's report and its Undo live on the computer that ran it, so the person's own computer goes first and
    // a server does it only when no computer claimed the day within the grace.
    claimDaily: async (day) => {
      const pick = resolvePick(settings.get(), undefined, 'main')
      return offload.claimRoutine('memory-daily', day, { text: 'End of day memory pass', account: pick.account, localFolder: true })
    },
    wrapRunner: <T extends object>(runner: T): T => {
      const settable = runner as { setMainRoute?: (route: MainRoute) => void }
      settable.setMainRoute?.({ holder: mainHolder, post: postMain, forwardCard })
      return new Proxy(runner, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown
          if (prop === 'send' && typeof value === 'function') {
            return async (text: string, attachments?: unknown[], chat?: string, origin?: unknown) => {
              if ((attachments ?? []).length === 0 && chat !== undefined && chat !== MAIN_CHAT && (await forward(chat, text, null))) return
              return (value as (...args: unknown[]) => Promise<void>).call(target, text, attachments, chat, origin)
            }
          }
          if (prop === 'stop' && typeof value === 'function') {
            return (chat?: string) => {
              if ((chat === undefined || chat === MAIN_CHAT) && (runningThere.has(MAIN_CHAT) || startingNow(MAIN_CHAT)) && mainThere !== '') {
                void offload.send(mainThere, 'chatstop', MAIN_CHAT).catch(() => undefined)
              }
              if (chat !== undefined && chat !== MAIN_CHAT) {
                void offload.routeChat(chat).then((to) => (to === null ? undefined : offload.send(to, 'chatstop', chat))).catch(() => undefined)
              }
              return (value as (chat?: string) => void).call(target, chat)
            }
          }
          if (prop === 'state' && typeof value === 'function') {
            return (chat?: string) => {
              const local = (value as (chat?: string) => RunState).call(target, chat)
              return state(local, chat ?? MAIN_CHAT)
            }
          }
          if (prop === 'states' && typeof value === 'function') {
            return () => {
              const local = (value as () => ChatRunInfo[]).call(target)
              const extra = [...runningThere].filter((chat) => !local.some((info) => info.chat === chat)).map((chat) => ({ chat, running: true, waiting: [], alongside: 0 }))
              return [...local.map((info) => (runningThere.has(info.chat) ? { ...info, running: true } : info)), ...extra]
            }
          }
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
        },
      })
    },
    state,
    shellFor: (chat) => chatShells.get(chat),
    stop: () => {
      clearInterval(takeBack)
      clearTimeout(firstSweep)
      main.stop()
      offTaken()
      offLeases()
      offClaims()
      offCards()
      offload.stop()
      helpers.setOffload(null)
    },
  }
}
