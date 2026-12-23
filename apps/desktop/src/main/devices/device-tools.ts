import { liveLocationTools } from './live-location'
import { DeviceQuestions } from './device-questions'
import type { TransferQueue } from './transfer-engine'
import { parseRequestSource, type RequestSource } from '../../shared/request-source'
import { requestById, requestFor } from '../runtime/request-source'
import { compareDeviceOrder } from '@agent/core'
/**
 * Shared device tools (docs/devices-protocol.md s11), the brain side.
 *
 * Every device advertises the tools it lets others use (`DeviceFacts.tools` in its hello; a node lists its own). The
 * hub keeps them on the device rows, finds a device for a tool (named, forgiving, or "best"), and calls it:
 *  - a device connected over RPC (a phone) gets the event `device.command` { id, kind: 'tool', tool, args, chatId,
 *    deadlineMs } and answers with the RPC `device.result(id, ok, value | error)`;
 *  - another node gets the same command as a synced `device_command` row; its DeviceToolRunner runs it and writes the
 *    result into the row, which replicates back;
 *  - an offline device's command waits in the row (delivered when it connects, expires after 10 minutes).
 * The agent waits up to the deadline (120 s, browser 600 s). A result that comes later is posted to the chat.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'

import {
  MAIN_CHAT,
  findMatches,
  pickMatch,
  schema,
  str,
  type DataChange,
  type DeviceCommandRow,
  type DeviceRow,
  type JsonObject,
  type Tool,
  type ToolContext,
} from '@agent/core'

import { listWhere, type DataStore } from '../runtime/data'
import { OPEN_STATUSES } from './commands'
import { latestOrigin } from './origin'
import { RESULT_UNKNOWN } from './ran-commands'
import { MAIN_IDLE_MS, runEnded } from '../browser/run-tabs'
import type { DeviceTool, DeviceToolGroup, DeviceToolResult, DevicesHost } from './types'
import { appNow } from '../clock/app-clock'

export const TOOL_GROUPS: readonly DeviceToolGroup[] = ['browser', 'notifications', 'files', 'shell', 'approval', 'phone', 'location', 'other']

/** What a device lets others use unless the person says otherwise: everything but its shell (and odds and ends). */
export const DEFAULT_SHARE: Readonly<Record<DeviceToolGroup, boolean>> = {
  browser: true,
  notifications: true,
  files: true,
  approval: true,
  phone: true,
  // A phone's phone_location: the phone itself asks him once before it answers.
  location: true,
  shell: false,
  other: false,
}

/** The phone tools only the Vault's biometric lock may call (docs/vault-card-gate.md). */
export const PHONE_GATE_TOOLS: ReadonlySet<string> = new Set(['vault_confirm', 'vault_enrol'])

export const DEFAULT_DEADLINE_MS = 120_000
export const BROWSER_DEADLINE_MS = 600_000
/** A question, approval or hand-over waits on a person: as long as the phone itself waits for them (RemoteAsk, 10 min). */
export const HUMAN_DEADLINE_MS = 600_000
const HUMAN_TOOLS: ReadonlySet<string> = new Set(['request_approval', 'ask_user', 'browser_handoff'])
/** How long one tool may take on another device. A person answering is not a machine call (26 Nov 2026: approvals died at 2 min). */
export function deadlineFor(tool: string, group: string): number {
  if (HUMAN_TOOLS.has(tool)) return HUMAN_DEADLINE_MS
  return group === 'browser' ? BROWSER_DEADLINE_MS : DEFAULT_DEADLINE_MS
}
const QUEUE_TTL_MS = 10 * 60_000
/** How long a caller waits on an offline device before it is told so (the job stays queued). */
export const OFFLINE_STATUS_MS = 25_000
/**
 * Another node heard from this recently counts as online even with no link from this side: a computer that dials in
 * to a server the server cannot dial back (a firewall, a userspace VPN) still replicates its commands both ways.
 * Its row's lastSeen is refreshed about once a minute while it talks to us (devices/service.ts seen).
 */
export const HEARD_MS = 150_000
/** How often a device connected here has its row's lastSeen refreshed (well inside HEARD_MS). */
const SEEN_EVERY_MS = 60_000
const MAX_RESULT_CHARS = 1_500_000
const MAX_TEXT_TO_AGENT = 12_000
/** A file to another computer travels in one message over its link (the link takes 48 MB; base64 adds a third). */
/** Work that is slow or heavy on a phone: a phone is the last choice for it. */
const HEAVY: ReadonlySet<DeviceToolGroup> = new Set(['browser', 'shell', 'files'])

/** Which group a tool of this app belongs to, by name, for a node's own catalogue. */
export function groupOf(name: string): DeviceToolGroup {
  // A learned app's tools run in the browser, so a device with the site signed in can run them for another.
  if (name.startsWith('browser_') || name === 'webapp_run' || name === 'webapp_test') return 'browser'
  if (name === 'notify_user' || name.startsWith('notification')) return 'notifications'
  if (name === 'send_file' || name === 'open_url' || name.startsWith('files_') || name.startsWith('file_')) return 'files'
  if (name === 'shell_run' || name === 'run_code') return 'shell'
  if (name === 'ask_user' || name === 'request_approval') return 'approval'
  return 'other'
}

export function shareOf(groups: Partial<Record<string, boolean>> | undefined): Record<DeviceToolGroup, boolean> {
  const out = { ...DEFAULT_SHARE }
  for (const group of TOOL_GROUPS) {
    const value = groups?.[group]
    if (typeof value === 'boolean') out[group] = value
  }
  return out
}

/** This node's own catalogue: its local tools in the groups it shares (names unchanged). */
export function catalogueOf(tools: Tool[], shared: Record<DeviceToolGroup, boolean>, only?: ReadonlySet<string>): DeviceTool[] {
  return tools
    .filter((tool) => (only === undefined || only.has(tool.spec.name)) && shared[groupOf(tool.spec.name)])
    .filter((tool) => groupOf(tool.spec.name) !== 'other')
    .map((tool) => ({
      name: tool.spec.name,
      description: tool.spec.description.slice(0, 600),
      params: tool.spec.schema as Record<string, unknown>,
      group: groupOf(tool.spec.name),
      readOnly: /^(browser_(look|read|snapshot|inspect|console|network)|files_(list|read|find))/.test(tool.spec.name),
    }))
}

/** A tool list as a device sent it, cleaned; anything malformed is dropped. */
export function cleanTools(value: unknown): DeviceTool[] {
  if (!Array.isArray(value)) return []
  const out: DeviceTool[] = []
  const seen = new Set<string>()
  for (const raw of value.slice(0, 200)) {
    if (typeof raw !== 'object' || raw === null) continue
    const o = raw as Record<string, unknown>
    const name = typeof o['name'] === 'string' ? o['name'].trim().slice(0, 64) : ''
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || seen.has(name)) continue
    seen.add(name)
    const group = TOOL_GROUPS.includes(o['group'] as DeviceToolGroup) ? (o['group'] as DeviceToolGroup) : 'other'
    const params = typeof o['params'] === 'object' && o['params'] !== null && !Array.isArray(o['params']) ? (o['params'] as Record<string, unknown>) : { type: 'object', properties: {} }
    out.push({ name, description: typeof o['description'] === 'string' ? o['description'].slice(0, 600) : '', params, group, readOnly: o['readOnly'] === true })
  }
  return out
}

/** Other names a device may give the same tool (a phone's own names). */
const ALIASES: Record<string, string[]> = {
  notify_user: ['notify', 'notification_post', 'notifications_post', 'notify_post'],
  send_file: ['file_send', 'files_receive', 'file_receive'],
  open_url: ['url_open', 'link_open'],
}

/** One name for every spelling of a tool: the key whose aliases include it, else the name itself. */
export function canonTool(name: string): string {
  if (name in ALIASES) return name
  for (const [key, others] of Object.entries(ALIASES)) if (others.includes(name)) return key
  return name
}

/** Does a device tool called `name` do what was asked for as `tool`? Either side may use any spelling. */
export function offers(name: string, tool: string): boolean {
  return name === tool || canonTool(name) === canonTool(tool)
}

function toolsOfRow(row: DeviceRow): DeviceTool[] {
  return cleanTools((row as DeviceRow & { tools?: unknown }).tools)
}

export interface ToolOutcome {
  ok: boolean
  /** done: answered; waiting: still running or queued (the result will come to the chat). */
  state: 'done' | 'failed' | 'waiting'
  text: string
  device: string
}

export interface DeviceToolHubDeps {
  transfers?: () => TransferQueue | null
  store: DataStore & { onChange(listener: (change: DataChange) => void): () => void }
  selfId: () => string
  /** This node's own tools that others may use (already filtered by its share switches), run in place for "self". */
  localTools?: () => Tool[]
  /**
   * What this node lends others as its hello says it (DeviceToolHost.catalogue). When given, this node's own row
   * carries exactly that list: the brain it links to writes the same row from that hello, and two different lists
   * used to overwrite each other every few seconds.
   */
  lentCatalogue?: () => DeviceTool[]
  /** A working link to another brain right now: a phone that brain holds is reached through it (its row replicates). */
  relayUp?: () => boolean
  /** This node's share switches (settings devicesShareGroups). */
  shareGroups?: () => Partial<Record<string, boolean>>
  /** Preferred device per group (settings devicesPreferred). */
  preferred?: () => Partial<Record<string, string>>
  /** Is a node (not on RPC) reachable now? Default: only RPC connections count. */
  reachable?: (deviceId: string) => boolean
  /**
   * A result that came after the agent stopped waiting. It goes to the run that asked (`owner`, e.g. "helper:<id>"),
   * never to another one: the app delivers it to that run, or drops it with a note on the run when it has ended.
   * No owner (a row from an older version): the chat.
   */
  noteBack: (chat: string, text: string, owner?: string) => void | Promise<void>
  /** Where pictures from devices are saved, so the model can see them ([[image:path]]). Files pulled from devices go next to it. */
  imageDir?: string
  /** Tests shorten how long the agent waits; the device still gets the real deadline. */
  waitMs?: number
  /** Tests shorten the wait after which an offline device is reported to the caller. */
  offlineStatusMs?: number
  now?: () => number
  /** The tick's period (tests shorten it). */
  tickMs?: number
}

interface Waiter {
  resolve: (row: DeviceCommandRow) => void
}

export class DeviceToolHub {
  private host: DevicesHost | null = null
  private readonly ephemeral = new Map<string, { target: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private readonly waiters = new Map<string, Waiter>()
  /**
   * Late results already handed on, by command id. Marked before the first await: two change events for the same
   * finished row (its own write and the copy replication brings back) used to post the same result twice.
   */
  private readonly told = new Set<string>()
  private offChange: (() => void) | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number
  private readonly questions: DeviceQuestions
  /**
   * Commands waiting for their device to connect, as the change events said. While there are none, the 3 s tick
   * does not read the commands at all (it read them every 3 s for nothing); every 20th tick reads anyway, so one
   * that arrived without an event still goes out within a minute.
   */
  private readonly queued = new Set<string>()
  private ticks = 0
  private seenOnce = false
  /** Devices seen connected at the last refresh, to spot a reconnect. */
  private readonly wasConnected = new Set<string>()
  /**
   * When a device's link here closed (it was connected at one refresh and not at the next). His PC links out to the
   * server; once that link is gone the server must not count the PC online for minutes on an older lastSeen.
   */
  private readonly lostAt = new Map<string, number>()
  /** Each device row as the last refresh read it: a long wait asks about that, not the row it started with. */
  private readonly latest = new Map<string, DeviceRow>()

  constructor(private readonly deps: DeviceToolHubDeps) {
    this.now = deps.now ?? appNow
    this.questions = new DeviceQuestions(deps.store, deps.selfId, this.now)
    this.offChange = deps.store.onChange((change) => {
      if (change.entity !== 'device_command' || change.row === undefined) return
      const row = change.row as DeviceCommandRow
      if (row.kind === 'tool' && row.status === 'queued') this.queued.add(row.id)
      else this.queued.delete(row.id)
      if (row.status === 'done' || row.status === 'failed' || row.status === 'expired') this.questions.forget(row.id)
      if (row.status === 'done' || row.status === 'failed') void this.settle(row)
    })
  }

  attach(host: DevicesHost): void {
    this.host = host
    host.addRpc('device.ask', (deviceId, args) => this.questions.ask(deviceId, args))
    host.addRpc('device.result', async (deviceId, args) => {
      const [id, ok, value] = args
      if (typeof id !== 'string') throw new Error('device.result needs a command id')
      return this.result(deviceId, id, ok === true, value)
    })
    void this.refresh()
    void this.deliverQueued().catch(() => undefined)
    this.timer = setInterval(() => {
      this.ticks += 1
      const sweep = this.ticks % 20 === 0
      void this.refresh()
        .then(() => (this.queued.size > 0 || sweep ? this.deliverQueued() : undefined))
        .catch(() => undefined)
    }, this.deps.tickMs ?? 3_000)
    this.timer.unref?.()
  }

  stop(): void {
    for (const pending of this.ephemeral.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Devices stopped'))
    }
    this.ephemeral.clear()
    this.questions.clear()
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.offChange?.()
    this.offChange = null
  }

  /** Keep each connected device's advertised tools on its row, and this node's own. */
  async refresh(): Promise<void> {
    this.questions.prune()
    const rows = await this.deps.store.list('device')
    const first = !this.seenOnce
    this.seenOnce = true
    for (const row of rows) {
      this.latest.set(row.id, row)
      const connected = row.id !== this.deps.selfId() && this.linked(row.id)
      const returned = connected && !this.wasConnected.has(row.id) && !first
      // Its link here just closed: from now it counts as away until it is heard from again (isOnline).
      if (!connected && this.wasConnected.has(row.id)) {
        this.lostAt.set(row.id, this.now())
        // A chunk in flight to a device that has just gone is answered now, not at the deadline: the transfer says
        // plainly that the link dropped and carries on when the device is back (his "transfers time out").
        this.dropEphemeral(row.id)
      }
      if (connected) {
        this.wasConnected.add(row.id)
        this.lostAt.delete(row.id)
      } else this.wasConnected.delete(row.id)
      if (returned) await this.resendSent(row.id).catch(() => undefined)
      // A device connected here is seen here: its row says so about once a minute, so the other nodes (a PC that
      // reaches his phone only through this server) know it is there to be reached.
      if (connected && this.now() - (typeof row.lastSeen === 'number' ? row.lastSeen : 0) > SEEN_EVERY_MS) {
        await this.deps.store.upsert('device', { id: row.id, lastSeen: this.now() } as Partial<DeviceRow> & { id: string })
      }
      let tools: DeviceTool[] | null = null
      if (row.id === this.deps.selfId()) {
        const lent = this.deps.lentCatalogue
        tools = lent !== undefined ? cleanTools(lent()) : catalogueOf(this.deps.localTools?.() ?? [], shareOf(this.deps.shareGroups?.()))
      } else if (this.host?.isConnected(row.id) === true) {
        const facts = this.host.factsOf(row.id) as (ReturnType<DevicesHost['factsOf']> & { tools?: unknown }) | null
        if (facts !== null && facts.tools !== undefined) tools = cleanTools(facts.tools)
      }
      if (tools === null) continue
      if (JSON.stringify(tools) === JSON.stringify(toolsOfRow(row))) continue
      await this.deps.store.upsert('device', { id: row.id, tools } as Partial<DeviceRow> & { id: string })
    }
  }

  /**
   * A device that dropped after it was sent a command may never have got it, or may have lost its answer: send the
   * unanswered ones again with the same id. The phone dedupes by id and resends its answer, so it runs exactly once.
   */
  async resendSent(deviceId: string): Promise<void> {
    const host = this.host
    if (host === null || !this.linked(deviceId)) return
    const rows = await listWhere(this.deps.store, 'device_command', { statuses: ['sent'] })
    for (const row of rows) {
      if (row.kind !== 'tool' || row.target !== deviceId || row.expiresAt <= this.now()) continue
      host.emit(row.target, 'device.command', toolPayload(row))
    }
  }

  /**
   * A device whose link here is open AND has said hello. A command sent before the hello is dropped by the server
   * (it sends events only to a link that said who it is), and nothing sent it again: it waited out its deadline.
   * Until the hello it stays queued, and the tick sends it.
   */
  private linked(id: string): boolean {
    return this.host?.isConnected(id) === true && this.host.factsOf(id) !== null
  }

  /** This node's own device id. */
  selfId(): string {
    return this.deps.selfId()
  }

  /** Another device connected right now (never this node itself): the card gate asks only a phone that is there. */
  isDeviceOnline(deviceId: string): boolean {
    if (deviceId === '' || deviceId === this.deps.selfId()) return false
    return this.host?.isConnected(deviceId) === true || this.deps.reachable?.(deviceId) === true
  }

  isOnline(row: DeviceRow): boolean {
    if (row.id === this.deps.selfId()) return true
    if (this.host?.isConnected(row.id) === true) return true
    if (this.deps.reachable?.(row.id) === true) return true
    const seen = typeof row.lastSeen === 'number' ? row.lastSeen : 0
    const lost = this.lostAt.get(row.id)
    const heard = seen > 0 && this.now() - seen < HEARD_MS && (lost === undefined || seen > lost)
    // A phone is reached only over an RPC connection: here (above), or at another brain this node has a working link
    // to. That brain delivers the replicated command and its answer replicates back (8 Dec 2026: his PC reaches his
    // phone through the server, which holds the phone's link). With no such link a phone not connected here is away.
    if (row.kind === 'phone' || row.kind === 'tablet') return heard && this.deps.relayUp?.() === true
    // A node that talked to us a moment ago.
    return heard
  }

  /** "offline since 14:02" (from its row's lastSeen), or plain "offline" when it was never seen. */
  private offlineSince(row: DeviceRow): string {
    const seen = this.lostAt.get(row.id) ?? (typeof row.lastSeen === 'number' ? row.lastSeen : 0)
    return seen > 0 ? `offline since ${hhmm(seen)}${dayOf(seen, this.now())}` : 'offline'
  }

  /** What devices_list shows. */
  async list(): Promise<Array<{ id: string; name: string; kind: string; online: boolean; state: string; self: boolean; groups: DeviceToolGroup[]; tools: string[] }>> {
    await this.refresh().catch(() => undefined)
    const rows = (await this.deps.store.list('device')).filter((row) => !row.revoked).sort((a, b) => compareDeviceOrder(a, b))
    return rows.map((row) => {
      const tools = toolsOfRow(row)
      const online = this.isOnline(row)
      return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        online,
        state: online ? 'online' : this.offlineSince(row),
        self: row.id === this.deps.selfId(),
        groups: [...new Set(tools.map((tool) => tool.group))],
        tools: tools.map((tool) => tool.name),
      }
    })
  }

  /**
   * The prompt's lines on his other devices (8 Dec 2026): the server holds the chat, yet he talks to the agent as if
   * it were on his PC and his phone. Which are online now (offline since when), and the tools that act on them.
   * Empty when no other device is linked.
   */
  async reachLine(): Promise<string> {
    const rows = (await this.deps.store.list('device')).filter((row) => !row.revoked && row.id !== this.deps.selfId()).sort((a, b) => compareDeviceOrder(a, b))
    if (rows.length === 0) return ''
    const phone = (row: DeviceRow): boolean => row.kind === 'phone' || row.kind === 'tablet'
    const named = rows.map((row) => `${row.name} (${phone(row) ? 'his phone' : row.kind === 'server' ? 'a server' : 'his computer'}, ${this.isOnline(row) ? 'online' : this.offlineSince(row)})`)
    return [
      `His linked devices: ${named.join(', ')}. One agent across his devices: when he says "my PC", "my phone" or "on my computer", act on that device yourself, as if you were on it.`,
      'device_tool with device "<name>" runs that device\'s own tools: on a computer files_list, files_read, files_write, files_move, file_send (brings a file here and gives its path), shell_run (commands and apps, when it lends its shell), screen_* and browser_*; on his phone phone_files and its other tools. devices_list shows what each one offers now. To put a file from here on his phone or PC: send_file with its device, or device_tool with tool send_file.',
      'A device that is offline cannot be reached: say so plainly (it is offline since when) instead of waiting on it.',
    ].join('\n')
  }

  /** The device meant by `ref` (id, name said loosely, or "best" for this tool), or why none. */
  async resolve(ref: string, tool: string, chat: string): Promise<{ row: DeviceRow } | { error: string }> {
    const rows = (await this.deps.store.list('device')).filter((row) => !row.revoked)
    const wanted = ref.trim()
    if (wanted === '' || wanted.toLowerCase() === 'best') {
      const row = await this.best(rows, tool, chat)
      if (row === null) {
        const holders = rows.filter((r) => toolsOfRow(r).some((t) => t.name === tool))
        return { error: holders.length === 0 ? `No linked device offers ${tool}.` : `The devices with ${tool} are offline: ${holders.map((r) => r.name).join(', ')}.` }
      }
      return { row }
    }
    const byId = rows.find((row) => row.id === wanted)
    if (byId !== undefined) return { row: byId }
    const hits = findMatches(wanted, rows.map((row, index) => ({ item: row, order: index, fields: [{ text: row.name, weight: 1 }, { text: `${row.kind} ${row.platform}`, weight: 0.7, fuzzy: false }] })))
    const { winner, close } = pickMatch(hits)
    if (winner !== null) return { row: winner.item }
    if (close.length > 0) return { error: `"${wanted}" could be ${close.map((hit) => hit.item.name).join(' or ')}. Say which.` }
    return { error: `No linked device called "${wanted}". Linked: ${rows.map((row) => row.name).join(', ') || 'none'}.` }
  }

  /** The device the newest message in the chat came from, when it is another device that offers this tool. */
  async originWith(chat: string, tool: string): Promise<string | null> {
    const origin = await latestOrigin(this.deps.store, chat)
    if (origin === null || origin.deviceId === this.deps.selfId()) return null
    const row = await this.deps.store.get('device', origin.deviceId)
    if (row === null || row.revoked) return null
    return toolsOfRow(row).some((t) => offers(t.name, tool)) ? row.id : null
  }

  /** The router (s11): the device the message came from, then the preferred one for the group, then by priority. */
  private async best(rows: DeviceRow[], tool: string, chat: string): Promise<DeviceRow | null> {
    const able = rows.filter((row) => this.isOnline(row) && toolsOfRow(row).some((t) => offers(t.name, tool)))
    if (able.length === 0) return null
    const origin = await latestOrigin(this.deps.store, chat)
    const fromOrigin = origin === null ? undefined : able.find((row) => row.id === origin.deviceId)
    if (fromOrigin !== undefined) return fromOrigin
    const group = toolsOfRow(able[0] as DeviceRow).find((t) => offers(t.name, tool))?.group ?? groupOf(tool)
    const preferredId = this.deps.preferred?.()[group]
    const preferred = preferredId === undefined ? undefined : able.find((row) => row.id === preferredId)
    if (preferred !== undefined) return preferred
    const phone = (row: DeviceRow): boolean => row.kind === 'phone' || row.kind === 'tablet'
    const heavy = HEAVY.has(group)
    return [...able].sort((a, b) => (heavy ? Number(phone(a)) - Number(phone(b)) : 0) || compareDeviceOrder(a, b))[0] ?? null
  }

  /** Transfer chunks stay on the wire, not in the replicated command history. */
  async callEphemeral(target: string, tool: string, args: JsonObject): Promise<unknown> {
    // The ONE transfer's two halves: a chunk in (receive_file) and a chunk out (transfer_serve). file_receive is the
    // older whole-file call, still answered by versions that have only that.
    if (!['receive_file', 'transfer_serve', 'file_receive', 'location_live_start', 'location_live_stop'].includes(tool)) throw new Error('This channel only carries file transfers and live location controls')
    const host = this.host
    if (host === null || !host.isConnected(target)) throw new Error('The device is not connected to this computer right now')
    const facts = host.factsOf(target)
    if (!cleanTools(facts?.tools).some((item) => offers(item.name, tool))) {
      // Say what is actually missing: an older app has no chunked tools at all, which is not the files group being off.
      const who = facts?.name ?? 'That device'
      const app = facts?.appVersion === undefined || facts.appVersion === '' ? '' : ` (version ${facts.appVersion})`
      throw new Error(`${who}${app} does not offer ${tool} over the link: its file tools are older than 0.2.184, or its files group is off.`)
    }
    const id = `file_${randomUUID()}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ephemeral.delete(id)
        reject(new Error('Device did not confirm the chunk'))
      }, this.deps.waitMs ?? DEFAULT_DEADLINE_MS)
      timer.unref?.()
      this.ephemeral.set(id, { target, resolve, reject, timer })
      host.emit(target, 'device.command', { id, kind: 'tool', tool, args, chatId: MAIN_CHAT, deadlineMs: DEFAULT_DEADLINE_MS })
    })
  }

  /** Call one tool on one device and wait for its answer (up to the deadline). */
  async call(ref: string, tool: string, args: JsonObject, chat: string = MAIN_CHAT, ctx?: ToolContext): Promise<ToolOutcome> {
    if (tool === 'send_file' && this.deps.transfers !== undefined) {
      const path = typeof args['path'] === 'string' ? args['path'].trim() : ''
      const name = typeof args['name'] === 'string' ? args['name'] : ''
      return this.sendFile(path, ref, name, chat)
    }
    // What connected devices offer right now (a phone that just said hello).
    await this.refresh().catch(() => undefined)
    const found = await this.resolve(ref, tool, chat)
    if ('error' in found) return { ok: false, state: 'failed', text: found.error, device: '' }
    const row = found.row
    const offered = toolsOfRow(row)
    const spec = offered.find((t) => t.name === tool) ?? offered.find((t) => offers(t.name, tool))
    if (spec !== undefined) tool = spec.name
    if (spec === undefined) {
      const names = offered.map((t) => t.name)
      return { ok: false, state: 'failed', device: row.name, text: (names.length === 0 ? `${row.name} offers no tools to other devices.` : `${row.name} has no ${tool}. It offers: ${names.join(', ')}.`) + switchedOff(row, tool) }
    }
    // This node itself: run it here.
    if (row.id === this.deps.selfId()) {
      const local = (this.deps.localTools?.() ?? []).find((t) => t.spec.name === tool)
      if (local === undefined || ctx === undefined) return { ok: false, state: 'failed', device: row.name, text: `${tool} cannot run here.` }
      const text = await local.run(args, ctx)
      return { ok: true, state: 'done', device: row.name, text }
    }
    const deadlineMs = deadlineFor(tool, spec.group)
    const at = this.now()
    const request = ctx?.requestId === undefined ? await requestFor(this.deps.store, chat, ctx?.owner?.startsWith('helper:') ? ctx.owner.slice(7) : '') : await requestById(this.deps.store, ctx.requestId)
    const commandId = `cmd_${randomUUID()}`
    if (ctx !== undefined) this.questions.remember(commandId, ctx, at + QUEUE_TTL_MS + deadlineMs)
    const command = await this.deps.store.upsert('device_command', {
      id: commandId,
      target: row.id,
      kind: 'tool',
      tool,
      args: JSON.stringify(args),
      deadlineMs,
      status: 'queued',
      note: '',
      chat,
      brainId: this.deps.selfId(),
      owner: ctx?.owner ?? '',
      ...(request === null ? {} : { body: JSON.stringify(request) }),
      expiresAt: at + QUEUE_TTL_MS + deadlineMs,
      updatedAt: at,
    } as Partial<DeviceCommandRow> & { target: string })
    // Away already: say so now instead of waiting on it (8 Dec 2026: an agent on the server waited minutes on a PC
    // that had dropped). The command stays queued and runs once if it comes back in time.
    if (!this.isOnline(row)) return { ok: false, state: 'waiting', device: row.name, text: this.offlineText(row, tool, command.id, at) }
    const answer = this.wait(command.id, this.deps.waitMs ?? deadlineMs, ctx?.signal, this.deps.offlineStatusMs ?? OFFLINE_STATUS_MS, () => !this.isOnline(this.latest.get(row.id) ?? row))
    if (this.linked(row.id)) await this.deliver(command)
    const done = await answer
    if (done === null) {
      const fresh = (await this.deps.store.get('device', row.id)) ?? row
      if (this.isOnline(fresh)) return { ok: false, state: 'waiting', device: row.name, text: `${row.name} is still working on ${tool}. Its result will come to you as a message when it arrives.` }
      // It was handed over before the device dropped: it may have run, so never "has not run" (that invites a second one).
      const last = await this.deps.store.get('device_command', command.id)
      if (last !== null && last.status !== 'queued') return { ok: false, state: 'waiting', device: row.name, text: this.unknownText(fresh, tool, command.id) }
      return { ok: false, state: 'waiting', device: row.name, text: this.offlineText(fresh, tool, command.id, at) }
    }
    return this.outcome(done, row.name)
  }

  /** Fail every chunk waiting on a device that just left, at once, with a reason. */
  private dropEphemeral(deviceId: string): void {
    const name = this.latest.get(deviceId)?.name ?? 'The device'
    for (const [id, pending] of this.ephemeral) {
      if (pending.target !== deviceId) continue
      this.ephemeral.delete(id)
      clearTimeout(pending.timer)
      pending.reject(new Error(`${name} went offline while the file was moving`))
    }
  }

  /** What the agent is told when the device is away: since when, that nothing ran, and what happens to the call. */
  private offlineText(row: DeviceRow, tool: string, id: string, at: number): string {
    return `${row.name} is ${this.offlineSince(row)}, so ${tool} has not run. Retrying: the call (${id}) is queued since ${hhmm(at)} and runs once if ${row.name} reconnects within 10 minutes; its result then comes to you as a message. If it stays offline you get a final note that ${row.name} stayed offline and ${tool} was not run. Tell the user if it matters.`
  }

  /** What the agent is told when the device dropped after it was sent the call. */
  private unknownText(row: DeviceRow, tool: string, id: string): string {
    return `${RESULT_UNKNOWN}: ${row.name} is ${this.offlineSince(row)} and dropped after it was sent ${tool} (${id}), so it may or may not have run. Do not send it again yet: if ${row.name} reconnects within 10 minutes its answer comes to you as a message, and it never runs twice. If nothing comes, check what it changed first.`
  }

  /**
   * Put a file from this node on one of his devices. A phone gets it through the resumable transfer queue (it may
   * need a brain that holds its link). Another computer gets it in one step over its link here (file_receive, into
   * its received files): the transfer queue only knows phones, and used to leave a file for the PC queued forever.
   */
  async sendFile(path: string, ref: string, name: string, chat: string): Promise<ToolOutcome> {
    const transfers = this.deps.transfers?.() ?? null
    if (transfers === null) return { ok: false, state: 'failed', text: 'Transfers are unavailable while Devices is off.', device: '' }
    if (path === '' || !isAbsolute(path) || !existsSync(path) || !statSync(path).isFile()) return { ok: false, state: 'failed', text: 'send_file needs the full path of an existing file on this computer.', device: '' }
    const target = await this.resolveFileTarget(ref === '' ? 'best' : ref, chat)
    if ('error' in target) return { ok: false, state: 'failed', text: target.error, device: '' }
    if (target.id === this.deps.selfId()) return { ok: true, state: 'done', text: `The file is already on this computer: ${path}`, device: target.name }
    const shown = (name.trim() !== '' ? name.trim() : basename(path)).slice(0, 200)
    // One path for every device, a phone and a computer alike: chunked, resumable, and the answer is a transfer id.
    try {
      const queued = await transfers.enqueue(path, target.id, shown)
      void transfers.tick().catch(() => undefined)
      const bytes = typeof queued.size === 'number' && Number.isFinite(queued.size) ? queued.size : 0
      const size = bytes === 0 ? 'size unknown' : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
      const row = await this.deps.store.get('device', target.id)
      const here = this.host?.isConnected(target.id) === true || this.deps.reachable?.(target.id) === true || this.deps.relayUp?.() === true
      // Never a bare "queued": either it is moving, or the person is told why not and when it will give up.
      const text = here
        ? `Transfer ${queued.id}: ${shown} (${size}) is queued and on its way to ${target.name}. transfer_status ${queued.id} follows it.`
        : `${target.name} is ${row === null ? 'offline' : this.offlineSince(row)}, so ${shown} (${size}) is kept here and goes the moment it is back: transfer ${queued.id}. It gives up with a reason after 30 minutes; transfer_status ${queued.id} says where it stands.`
      return { ok: true, state: 'waiting', text, device: target.name }
    } catch (error) {
      return { ok: false, state: 'failed', text: `Could not start the transfer: ${error instanceof Error ? error.message : String(error)}`, device: target.name }
    }
  }

  /**
   * Pull a file FROM one of his devices (the same engine, the other direction): the other side serves it chunk by
   * chunk over the link, and it lands here where the caller wants it.
   */
  async pullFile(ref: string, remotePath: string, saveTo: string, name: string, chat: string = MAIN_CHAT): Promise<ToolOutcome> {
    const transfers = this.deps.transfers?.() ?? null
    if (transfers === null) return { ok: false, state: 'failed', text: 'Transfers are unavailable while Devices is off.', device: '' }
    const path = remotePath.trim()
    if (path === '') return { ok: false, state: 'failed', text: 'A pull needs the full path of the file on the other device.', device: '' }
    const target = await this.resolve(ref === '' ? 'best' : ref, 'transfer_serve', chat)
    if ('error' in target) return { ok: false, state: 'failed', text: target.error, device: '' }
    try {
      const row = await transfers.pull(target.row.id, path, saveTo, name)
      void transfers.tick().catch(() => undefined)
      return { ok: true, state: 'waiting', text: `Transfer ${row.id}: pulling ${row.name} from ${target.row.name}. It lands at ${row.targetPath}. Use transfer_status ${row.id} to follow it.`, device: target.row.name }
    } catch (error) {
      return { ok: false, state: 'failed', device: target.row.name, text: `${target.row.name} could not start the pull: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  async resolveFileTarget(ref: string, chat: string): Promise<{ id: string; name: string } | { error: string }> {
    if (ref.toLowerCase() === 'best') {
      const origin = await latestOrigin(this.deps.store, chat)
      if (origin !== null && origin.deviceId !== this.deps.selfId()) {
        const row = await this.deps.store.get('device', origin.deviceId)
        if (row !== null && !row.revoked) return { id: row.id, name: row.name }
      }
      const rows = (await this.deps.store.list('device')).filter((row) => !row.revoked && (row.kind === 'phone' || row.kind === 'tablet')).sort(compareDeviceOrder)
      if (rows[0] !== undefined) return { id: rows[0].id, name: rows[0].name }
      return { error: 'No linked phone was found.' }
    }
    const result = await this.resolve(ref, 'receive_file', chat)
    return 'error' in result ? result : { id: result.row.id, name: result.row.name }
  }

  /** A device's answer over RPC. Only the target may answer its command. */
  async result(deviceId: string, id: string, ok: boolean, value: unknown): Promise<boolean> {
    const pending = this.ephemeral.get(id)
    if (pending !== undefined) {
      if (pending.target !== deviceId) return false
      this.ephemeral.delete(id)
      clearTimeout(pending.timer)
      if (ok) pending.resolve(value)
      else pending.reject(new Error(typeof value === 'string' ? value : 'Device rejected the chunk'))
      return true
    }
    const row = await this.deps.store.get('device_command', id)
    if (row === null || row.target !== deviceId) return false
    if (row.status === 'done' || row.status === 'failed' || row.status === 'expired') return true
    // A file pulled for an agent here (a phone's file, the PC's file_send) is written to disk here before the row
    // keeps the answer: a row holds at most 1.5 MB, and the agent needs a path it can open, not base64.
    const kept = ok && row.brainId === this.deps.selfId() ? this.keepFiles(value) : value
    await this.deps.store.upsert('device_command', { id, status: ok ? 'done' : 'failed', result: encodeResult(kept), updatedAt: this.now() } as Partial<DeviceCommandRow> & { id: string })
    return true
  }

  /** Every { type: 'file', data } in a device's answer saved on this node, and replaced by where it now is. */
  private keepFiles(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((each) => this.keepFiles(each))
    if (typeof value !== 'object' || value === null) return value
    const o = value as Record<string, unknown>
    if (o['type'] === 'file' && typeof o['data'] === 'string') {
      const name = typeof o['name'] === 'string' ? o['name'] : 'file'
      const path = this.saveFile(o['data'], name)
      const { data: _data, ...rest } = o
      void _data
      return path === null ? { ...rest, error: 'It could not be saved here.' } : { ...rest, path, savedOn: this.deps.selfId() }
    }
    return Object.fromEntries(Object.entries(o).map(([k, inner]) => [k, this.keepFiles(inner)]))
  }

  /** Queued tool commands for devices that are on RPC now. */
  async deliverQueued(): Promise<void> {
    const host = this.host
    if (host === null) return
    const rows = await listWhere(this.deps.store, 'device_command', { statuses: ['queued'] })
    // What the read found is the truth: expired ones stop counting, missed ones start.
    this.queued.clear()
    for (const row of rows) {
      if (row.kind !== 'tool' || row.status !== 'queued' || row.expiresAt <= this.now()) continue
      this.queued.add(row.id)
      if (this.linked(row.target)) await this.deliver(row)
    }
  }

  private async deliver(row: DeviceCommandRow): Promise<void> {
    this.host?.emit(row.target, 'device.command', toolPayload(row))
    await this.deps.store.upsert('device_command', { id: row.id, status: 'sent', updatedAt: this.now() })
  }

  /** Waits for the answer; every `probeMs` it asks `offline()` and gives up early (null) while the device is away. */
  private wait(id: string, ms: number, signal?: AbortSignal, probeMs?: number, offline?: () => boolean): Promise<DeviceCommandRow | null> {
    return new Promise((resolve) => {
      const finish = (row: DeviceCommandRow | null): void => {
        clearTimeout(timer)
        if (probe !== null) clearInterval(probe)
        signal?.removeEventListener('abort', onAbort)
        this.waiters.delete(id)
        resolve(row)
      }
      const onAbort = (): void => finish(null)
      const timer = setTimeout(() => finish(null), ms)
      timer.unref?.()
      const probe =
        probeMs !== undefined && offline !== undefined && probeMs < ms
          ? setInterval(() => {
              if (offline()) finish(null)
            }, probeMs)
          : null
      probe?.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.set(id, { resolve: (row) => finish(row) })
    })
  }

  /**
   * A finished command: hand it to whoever waits, else (ours, late) to the run that asked for it, exactly once.
   * The id is marked in memory before any await, and in the row ('told') for after a restart.
   */
  private async settle(row: DeviceCommandRow): Promise<void> {
    if (row.kind !== 'tool') return
    const waiter = this.waiters.get(row.id)
    if (waiter !== undefined) {
      this.told.add(row.id)
      waiter.resolve(row)
      return
    }
    if (row.brainId !== this.deps.selfId() || row.note === 'told' || this.told.has(row.id)) return
    this.told.add(row.id)
    const fresh = await this.deps.store.get('device_command', row.id)
    if (fresh !== null && fresh.note === 'told') return
    await this.deps.store.upsert('device_command', { id: row.id, note: 'told' })
    const device = (await this.deps.store.get('device', row.target))?.name ?? 'the device'
    const outcome = this.outcome(row, device)
    await this.deps.noteBack(row.chat, `[Device result: ${row.tool ?? 'tool'} on ${device} ${outcome.ok ? 'finished' : outcome.text.startsWith(RESULT_UNKNOWN) ? 'may or may not have finished' : 'failed'}: ${outcome.text}]`, row.owner ?? '')
  }

  private outcome(row: DeviceCommandRow, device: string): ToolOutcome {
    const ok = row.status === 'done'
    return { ok, state: ok ? 'done' : 'failed', device, text: this.render(decodeResult(row.result), ok) }
  }

  /**
   * A device's value as text for the model; pictures become files it can see, and a file a device sent becomes a
   * path on this node. A plain answer ({ text }, or the phone's list of text and image parts) reads as its text.
   */
  private render(value: unknown, ok: boolean): string {
    if (typeof value === 'string') return clip(value)
    if (value === null || value === undefined) return ok ? 'Done.' : 'It failed.'
    const images: string[] = []
    const files: string[] = []
    const strip = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(strip)
      if (typeof v === 'object' && v !== null) {
        const o = v as Record<string, unknown>
        if (o['type'] === 'image' && typeof o['data'] === 'string') {
          const path = this.saveImage(o['data'], typeof o['mime'] === 'string' ? o['mime'] : 'image/png')
          if (path !== null) images.push(path)
          return '[picture]'
        }
        if (o['type'] === 'file') {
          files.push(this.fileLine(o))
          return '[file]'
        }
        return Object.fromEntries(Object.entries(o).map(([k, inner]) => [k, strip(inner)]))
      }
      return v
    }
    const cleaned = strip(value)
    const text = plainText(cleaned) ?? JSON.stringify(cleaned)
    return clip([text === '[file]' ? '' : text, ...files, ...images.map((path) => `[[image:${path}]]`)].filter((line) => line !== '').join('\n'))
  }

  /** One line for a file in a device's answer: where it is now, on this node or on the device. */
  private fileLine(o: Record<string, unknown>): string {
    const name = typeof o['name'] === 'string' ? o['name'] : 'file'
    const size = typeof o['size'] === 'number' ? ` (${sizeText(o['size'])})` : ''
    if (typeof o['data'] === 'string') {
      const path = this.saveFile(o['data'], name)
      return path === null ? `${name}${size} came back but could not be saved here.` : `File ${name}${size} saved on this computer: ${path}`
    }
    const path = typeof o['path'] === 'string' ? o['path'] : ''
    if (path === '') return `${name}${size}: ${typeof o['error'] === 'string' ? o['error'] : 'no copy came back.'}`
    if (o['savedOn'] === this.deps.selfId()) return `File ${name}${size} saved on this computer: ${path}`
    return `${name}${size} is at ${path} on that device.`
  }

  /** A file a device sent, kept beside its pictures under its own name (a number added when the name is taken). */
  private saveFile(base64: string, name: string): string | null {
    try {
      const dir = this.deps.imageDir ?? join(tmpdir(), 'agent-device-images')
      mkdirSync(dir, { recursive: true })
      const raw = basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
      const clean = raw === '' || raw === '.' || raw === '..' ? 'file' : raw.slice(0, 120)
      const ext = extname(clean)
      let path = join(dir, clean)
      for (let n = 2; existsSync(path); n += 1) path = join(dir, `${clean.slice(0, clean.length - ext.length)} (${n})${ext}`)
      writeFileSync(path, Buffer.from(base64, 'base64'))
      return path
    } catch {
      return null
    }
  }

  private saveImage(base64: string, mime: string): string | null {
    try {
      const dir = this.deps.imageDir ?? join(tmpdir(), 'agent-device-images')
      mkdirSync(dir, { recursive: true })
      const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png'
      const path = join(dir, `${randomUUID()}.${ext}`)
      writeFileSync(path, Buffer.from(base64, 'base64'))
      return path
    } catch {
      return null
    }
  }
}

function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** " on 7 Dec" when that moment was not today, else nothing. */
function dayOf(ms: number, now: number): string {
  const d = new Date(ms)
  return d.toDateString() === new Date(now).toDateString() ? '' : ` on ${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`
}

/** A computer's group the person switches off (Settings > Devices on that computer), named so the agent can say which. */
const NODE_GROUP_OF: Record<string, string> = {
  shell_run: 'shell',
  run_code: 'shell',
  screen_windows: 'shell',
  screen_read: 'shell',
  screen_act: 'shell',
  files_list: 'files',
  files_read: 'files',
  files_find: 'files',
  files_write: 'files',
  files_move: 'files',
  file_send: 'files',
  file_receive: 'files',
}

/** Why a computer may lack a tool it has: its group is switched off there. Nothing for a phone (its own settings say). */
function switchedOff(row: DeviceRow, tool: string): string {
  if (row.kind === 'phone' || row.kind === 'tablet') return ''
  const group = NODE_GROUP_OF[tool] ?? (tool.startsWith('browser_') ? 'browser' : '')
  if (group === '') return ''
  return ` ${row.name} does not lend its ${group} tools now: the user switches that on there (Settings > Devices > What your other devices may use here: ${group}), or the agent on ${row.name} can with device_share.`
}

export function toolPayload(row: DeviceCommandRow): Record<string, unknown> {
  return { ...(row.owner === undefined ? {} : { owner: row.owner }), ...(row.body === undefined ? {} : { request: decodeResult(row.body) }), id: row.id, kind: 'tool', tool: row.tool ?? '', args: decodeResult(row.args) ?? {}, chatId: row.chat, deadlineMs: row.deadlineMs ?? DEFAULT_DEADLINE_MS }
}

function encodeResult(value: unknown): string {
  const text = JSON.stringify(value ?? null) ?? 'null'
  return text.length > MAX_RESULT_CHARS ? JSON.stringify('The result was too big to send back.') : text
}

function decodeResult(text: string | undefined): unknown {
  if (text === undefined || text === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/** The words of a plain answer: a string, { text } (with pictures beside it), or a list of text parts. */
function plainText(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts = value.map((part) => plainText(part))
    return parts.every((part) => part !== null) ? parts.filter((part) => part !== '' && part !== '[picture]').join('\n') : null
  }
  if (typeof value !== 'object' || value === null) return null
  const o = value as Record<string, unknown>
  const keys = Object.keys(o).filter((key) => key !== 'images' && key !== 'type')
  if (keys.length === 1 && keys[0] === 'text' && typeof o['text'] === 'string' && (o['type'] === undefined || o['type'] === 'text')) return o['text']
  return null
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}

function clip(text: string): string {
  return text.length > MAX_TEXT_TO_AGENT ? `${text.slice(0, MAX_TEXT_TO_AGENT)}\n[cut]` : text
}

// ---- the runner: this node runs tools other brains ask of it ----------------------------------------------------

export interface DeviceToolRunnerDeps {
  store: DataStore & { onChange(listener: (change: DataChange) => void): () => void }
  selfId: () => string
  /** The tools this node lets others use (its local tools). */
  tools: () => Tool[]
  shareGroups?: () => Partial<Record<string, boolean>>
  /** The context a tool runs with here: the person on this node answers ask_user / request_approval. */
  context?: (chat: string, signal: AbortSignal, owner?: string, request?: RequestSource) => Partial<ToolContext>
  /**
   * This node's lent tools (DeviceToolHost.run through DevicesService.runTool). When given, a command from a row runs
   * there, exactly as one over the link to the brain: the same tools, the same share switches, and one run per id
   * when both bring the same command.
   */
  lent?: (command: unknown) => Promise<DeviceToolResult>
  /**
   * The brain this node's link serves now (DevicesService.servingTo). That brain sends its commands over the link,
   * so its rows are left to it here; the run-once guard above covers a command caught on both.
   */
  servingTo?: () => string | null
  now?: () => number
  /** The safety sweep's period (tests shorten it). */
  sweepMs?: number
}

/** How often the runner looks for a command whose change event it missed. */
export const RUNNER_SWEEP_MS = 60_000

export class DeviceToolRunner {
  private readonly running = new Set<string>()
  private offChange: (() => void) | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: DeviceToolRunnerDeps) {}

  start(): void {
    this.offChange = this.deps.store.onChange((change) => {
      if (change.entity === 'device_command' && change.row !== undefined) void this.consider(change.row as DeviceCommandRow)
    })
    // A command for this device runs the moment its row arrives (the change above). This sweep only catches one
    // whose event was missed; it was a database read every 5 s on an idle app.
    this.timer = setInterval(() => void this.scan(), this.deps.sweepMs ?? RUNNER_SWEEP_MS)
    this.timer.unref?.()
    void this.scan()
  }

  stop(): void {
    this.offChange?.()
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  async scan(): Promise<void> {
    for (const row of await listWhere(this.deps.store, 'device_command', { statuses: OPEN_STATUSES })) await this.consider(row)
  }

  async consider(row: DeviceCommandRow): Promise<void> {
    const now = (this.deps.now ?? appNow)()
    if (row.kind !== 'tool' || row.target !== this.deps.selfId()) return
    if (row.status !== 'queued' && row.status !== 'sent') return
    if (row.expiresAt <= now || this.running.has(row.id)) return
    if (row.brainId !== undefined && row.brainId !== '' && this.deps.servingTo?.() === row.brainId) return
    this.running.add(row.id)
    try {
      await this.deps.store.upsert('device_command', { id: row.id, status: 'sent', note: 'running', updatedAt: now })
      const lent = this.deps.lent
      if (lent !== undefined) {
        const result = await lent(toolPayload(row))
        await this.finish(row.id, result.ok, result.ok ? result.value : result.error)
        // The lent tools run as owner "device" (runner.deviceToolContext), as over the link: that tab closes when idle.
        if (groupOf(row.tool ?? '') === 'browser') runEnded('device', MAIN_IDLE_MS)
        return
      }
      const tool = this.deps.tools().find((t) => t.spec.name === row.tool)
      const shared = shareOf(this.deps.shareGroups?.())
      if (tool === undefined || !shared[groupOf(tool.spec.name)]) {
        await this.finish(row.id, false, `This device does not share ${row.tool ?? 'that tool'}.`)
        return
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), row.deadlineMs ?? DEFAULT_DEADLINE_MS)
      try {
        const extra = this.deps.context?.(row.chat, controller.signal, row.owner, parseRequestSource(decodeResult(row.body)) ?? undefined) ?? {}
        const ctx: ToolContext = {
          agentLabel: 'device',
          owner: `device:${row.brainId}`,
          chat: row.chat,
          activity: async () => 0,
          updateActivity: async () => undefined,
          ask: async () => null,
          approve: async () => false,
          notify: async () => undefined,
          signal: controller.signal,
          ...extra,
        }
        const args = decodeResult(row.args)
        const text = await tool.run(typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as JsonObject) : {}, ctx)
        await this.finish(row.id, true, text)
      } catch (error) {
        await this.finish(row.id, false, error instanceof Error ? error.message : 'It failed.')
      } finally {
        clearTimeout(timer)
        // Another brain's browser work here: its tab closes once it has been idle a few minutes (browser/run-tabs.ts).
        if (groupOf(tool.spec.name) === 'browser') runEnded(`device:${row.brainId}`, MAIN_IDLE_MS)
      }
    } finally {
      this.running.delete(row.id)
    }
  }

  private async finish(id: string, ok: boolean, value: unknown): Promise<void> {
    await this.deps.store.upsert('device_command', { id, status: ok ? 'done' : 'failed', result: encodeResult(value), note: '', updatedAt: (this.deps.now ?? appNow)() } as Partial<DeviceCommandRow> & { id: string })
  }
}

// ---- the agent's tools ------------------------------------------------------------------------------------------

export interface DeviceAgentToolDeps {
  hub: () => DeviceToolHub | null
}

export function deviceAgentTools(deps: DeviceAgentToolDeps): Tool[] {
  return [devicesListTool(deps), deviceToolTool(deps), ...liveLocationTools()]
}

function devicesListTool(deps: DeviceAgentToolDeps): Tool {
  return {
    spec: {
      name: 'devices_list',
      description: "List the user's linked devices (phones, computers, servers): which are online and which tool groups each lets you use (browser, notifications, files, shell, approval, phone, location: phone_location gives the phone's position and suburb).",
      schema: schema([], {}),
    },
    run: async () => {
      const hub = deps.hub()
      if (hub === null) return 'Devices is off on this computer: there are no linked devices.'
      const list = await hub.list()
      if (list.length === 0) return 'No linked devices.'
      return list
        .map((d) => `- ${d.name} (${d.kind}${d.self ? ', this computer' : ''}, ${d.state}, id ${d.id}): ${d.groups.length === 0 ? 'no shared tools' : `${d.groups.join(', ')}; tools ${d.tools.join(', ')}`}`)
        .join('\n')
    },
  }
}

function deviceToolTool(deps: DeviceAgentToolDeps): Tool {
  return {
    spec: {
      name: 'device_tool',
      description:
        'Run one tool on one of the user\'s linked devices (see devices_list), as if you were on it: files on their PC (files_list, files_read, files_write, files_move; file_send brings one here and gives its path), commands and apps there (shell_run, when it lends its shell), its browser, their phone\'s files (phone_files) and browser, a notification or a question on their phone, where their phone is (phone_location). An offline device is reported at once; nothing waits on it. device: its name or id, or "best" to let the app choose (the device the user wrote from first).',
      schema: schema(['device', 'tool'], {
        device: str('Device name or id, or "best"'),
        tool: str("The tool's name on that device, from devices_list"),
        args: { type: 'object', description: 'The tool\'s arguments' },
      }),
    },
    run: async (input, ctx) => {
      const hub = deps.hub()
      if (hub === null) return 'Devices is off on this computer: there are no linked devices.'
      const tool = typeof input['tool'] === 'string' ? input['tool'].trim() : ''
      if (tool === '') return 'Name the tool to run (see devices_list).'
      // His phone's Vault confirmations are asked only by the Vault itself (vault/card-gate.ts), never by an agent.
      if (PHONE_GATE_TOOLS.has(tool)) return `${tool} is asked only by the Vault itself. Use the item with a {{vault:...}} placeholder, vault_use_card or vault_lock.`
      const args = typeof input['args'] === 'object' && input['args'] !== null && !Array.isArray(input['args']) ? (input['args'] as JsonObject) : {}
      const outcome = await hub.call(typeof input['device'] === 'string' ? input['device'] : 'best', tool, args, ctx.chat ?? MAIN_CHAT, ctx)
      return outcome.state === 'done' ? `On ${outcome.device}: ${outcome.text}` : outcome.text
    },
  }
}

// ---- a `device` argument on the local tools ----------------------------------------------------------------------

/** Local tools that can run on another device instead (s11). */
export const DEVICE_ARG_TOOLS: ReadonlySet<string> = new Set(['notify_user', 'ask_user', 'request_approval', 'send_file', 'open_url'])

const BLOCKED = /\b(403|429)\b|forbidden|too many requests|captcha|access denied|are you a robot|verify you are human/i

/**
 * Whether this run may ring him itself. Only the main agent (and his routines) talks to him (8 Dec 2026): a helper or a
 * project chat's agent reports to whoever started it, so its notify_user is never sent to his phone or another device;
 * it runs here, where its tool context hands the note to the main agent instead (runtime/runner.ts noteToMain,
 * runtime/helpers.ts).
 */
export function ringsHim(ctx: { owner?: string; chat?: string }): boolean {
  const owner = ctx.owner ?? 'main'
  if (owner.startsWith('helper:') || owner.startsWith('chat:')) return false
  return (ctx.chat ?? MAIN_CHAT) === MAIN_CHAT
}

/**
 * Give the browser tools, notify_user, ask_user, request_approval, send_file and open_url an optional `device`
 * argument. Without it they act here as before (open_url and send_file already go to the device the message came
 * from); with it they run on that device. A browser call here that hits a block also says which linked devices
 * have a browser.
 */
export function withDeviceArg(tools: Tool[], hub: () => DeviceToolHub | null): Tool[] {
  return tools.map((tool) => {
    const name = tool.spec.name
    const browser = name.startsWith('browser_')
    if (name === 'send_file' && (tool.spec.schema['properties'] as Record<string, unknown> | undefined)?.['device'] !== undefined) return tool
    if (!browser && !DEVICE_ARG_TOOLS.has(name)) return tool
    const props = (tool.spec.schema['properties'] ?? {}) as JsonObject
    return {
      spec: {
        ...tool.spec,
        schema: { ...tool.spec.schema, properties: { ...props, device: { type: 'string', description: 'Optional: run this on one of the user\'s linked devices (name, id or "best"). Leave out to run here.' } } },
      },
      run: async (input, ctx) => {
        const device = typeof input['device'] === 'string' ? input['device'].trim() : ''
        const { device: _drop, ...rest } = input
        void _drop
        const active = hub()
        // A notification goes to the device the user wrote from, like open_url and send_file; never from a run that
        // may not ring him (a helper, a project chat): that one stays here and goes to the main agent.
        const quiet = name === 'notify_user' && !ringsHim(ctx)
        const target = quiet ? '' : device !== '' ? device : name === 'notify_user' && active !== null ? ((await active.originWith(ctx.chat ?? MAIN_CHAT, name)) ?? '') : ''
        if (target !== '' && active !== null) {
          // The chat is the record (7 Dec 2026): a note that rings on another device is written here as a chat row
          // first, so it can never exist only in a notification shade.
          if (name === 'notify_user') {
            await ctx.recordNote?.(typeof rest['title'] === 'string' ? rest['title'] : '', typeof rest['body'] === 'string' ? rest['body'] : '')
          }
          const outcome = await active.call(target, name, rest, ctx.chat ?? MAIN_CHAT, ctx)
          if (outcome.state !== 'done') return outcome.text
          return phrase(name, outcome)
        }
        const text = await tool.run(rest, ctx)
        if (!browser || active === null || !BLOCKED.test(text)) return text
        const others = (await active.list().catch(() => [])).filter((d) => !d.self && d.groups.includes('browser'))
        if (others.length === 0) return text
        const names = others.map((d) => `${d.name} (${d.online ? 'online' : 'offline'})`).join(', ')
        return `${text}\n\n[This site may be blocking this computer. Linked devices with a browser: ${names}. You can retry with device: "<name>" or "best".]`
      },
    }
  })
}

function phrase(name: string, outcome: ToolOutcome): string {
  if (name === 'ask_user') return `The user answered on ${outcome.device}: ${outcome.text}`
  if (name === 'request_approval') {
    const yes = /^(true|yes|approve|approved)\b/i.test(outcome.text.replace(/^"|"$/g, ''))
    return yes ? `The user approved on ${outcome.device}.` : `The user declined on ${outcome.device}.`
  }
  return `On ${outcome.device}: ${outcome.text}`
}

// ---- late results: back to the run that asked ----------------------------------------------------------------------

export interface LateRoute {
  /** Hand a note to a chat's agent (runner.deliver). */
  deliver: (text: string, chat: string) => void | Promise<void>
  /** Hand a note to one helper (HelperManager.lateResult): delivered while it works, else dropped with a card line. */
  helper: (id: string, text: string) => Promise<'delivered' | 'dropped' | 'unknown'>
}

/**
 * Where a device result or note that came after its run stopped waiting goes: only to the run that made the command.
 * A helper's goes to that helper (never to the main chat); a routine's run is over, so it is dropped; the main agent's
 * and a chat's go to that chat. A row with no owner (an older version made it) goes to its chat, as before.
 */
export async function routeLate(route: LateRoute, chat: string, text: string, owner = ''): Promise<'chat' | 'helper' | 'dropped'> {
  if (owner.startsWith('helper:')) {
    const where = await route.helper(owner.slice('helper:'.length), text)
    return where === 'delivered' ? 'helper' : 'dropped'
  }
  if (owner === 'routine') return 'dropped'
  await route.deliver(text, chat)
  return 'chat'
}
