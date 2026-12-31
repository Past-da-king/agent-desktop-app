import { WATCHDOG_NOTICE } from './control'
import { compareDeviceOrder } from '@agent/core'
import { watchHolds } from '../main/runtime/holds'
import { peerNoteAudio, peerNoteLive } from '../main/voice/peer-audio'
import { vaultBackupKeys, vaultGroqKey } from '../main/voice/keyring'
import { ActsForMe } from '../main/runtime/acts-for-me'
/**
 * The agent runtime without Electron: the same modules `main/index.ts` startServices composes (Store, settings,
 * secrets, accounts, runner, helpers, routines, memory, connected and learned apps), with small adapters where the
 * desktop app uses Electron (paths, safeStorage, notifications, the browser, windows, dialogs).
 *
 * Kept as a parallel composition on purpose: index.ts is edited by other work, and the headless node must not pull
 * in anything that imports 'electron'. The app contract (every ipc handler) is collected into a table, so the node
 * server can serve the same methods over /v1/rpc that the window calls over IPC.
 */
import { registerLocationControl } from './location-control'
import { mkdirSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_SETTINGS, EARLIER_CHATS_PROJECT, MAIN_CHAT, MEMORY_DAILY_ROUTINE, providerFor, type Tool } from '@agent/core'
import { ShownMedia } from '../main/media/shown'
import { latestOrigin } from '../main/devices/origin'
import { Recordings } from '../main/recordings/store'
import { recoveredNoticeText, startRecordingsUpkeep } from '../main/recordings/upkeep'
import { chatTag } from '../main/runtime/chat-lines'

import { AccountService } from '../main/account'
import { AccountStore, migrateLegacyAccount } from '../main/accounts'
import { ProfileStore } from '../main/apps/profiles'
import { AppsService } from '../main/apps/service'
import { ConnectedAppsFile, LearnedStore } from '../main/apps/store'
import { FileBrainLocks } from '../main/brain-locks'
import { Store } from '../main/db'
import { appClock, watchOsClock } from '../main/clock/app-clock'
import { HandlerRegistry, recordHandlers } from '../main/devices/registry'
import { devicesState, ownBrainIds, type DevicesSyncDeps } from '../main/devices/sync'
import { TurnLeases } from '../main/runtime/turns'
import { registerWorkersIpc } from '../main/workers/ipc'
import { VaultStore } from '../main/vault/store'
import { BrowserVault } from '../main/vault/browser-vault'
import { setVaultRedactor } from '../main/vault/redact'
import { registerVaultIpc } from '../main/vault/ipc'
import { guardTools } from '../main/vault/guard'
import { VAULT_EVENTS } from '../shared/vault-channels'
import { registerVoiceIpc } from '../main/voice/ipc'
import { HelperFeed } from '../main/devices/helper-feed'
import { createAntigravityMedia } from '../main/voice/antigravity'
import { VoiceService, transcribeLimitMs } from '../main/voice/service'
import { createInstantSend, takePiecesOf } from '../main/dictation/instant'
import { passLimitMs } from '../main/dictation/pending'
import { createTakeBatch } from '../main/dictation/take-batch'
import { speechLanguages } from '../main/dictation/transcriber'
import { dictationWordsFromProjects, vocabularyFrom } from '../main/memory/vocabulary'
import { EventRouter } from '../main/workers/router'
import { killLeftover, killTree, spawnWorker } from '../main/workers/spawn'
import { WorkerStore } from '../main/workers/store'
import { Supervisor } from '../main/workers/supervisor'
import { registerIpc, type IpcMainLike } from '../main/ipc'
import { Logger } from '../main/logger'
import { RunGitHook } from '../main/git/hook'
import { vaultHashesOf, type VaultHashes } from '../main/git/secret-scan'
import { ChatIndex } from '../main/memory/chat-index'
import { registerMemoryHistoryIpc } from '../main/memory/history-ipc'
import { registerMemoryIpc } from '../main/memory/ipc'
import { dailyRoutineSlot, ensureDailyRoutine, recordDailyRun, resultLine } from '../main/memory/routine'
import { MemoryService } from '../main/memory/service'
import { MemoryTidy, TidyFile } from '../main/memory/tidy'
import { UpkeepFile } from '../main/memory/upkeep-log'
import { savePastedFile } from '../main/pasted'
import { adoptEarlierChats } from '../main/projects/earlier'
import { CliHost } from '../main/runtime/cli-host'
import { hostEnvironment } from '../main/runtime/environment-host'
import { HelperManager } from '../main/runtime/helpers'
import { Runner } from '../main/runtime/runner'
import { ProjectAgentRows } from '../main/runtime/project-agents'
import { Scheduler } from '../main/runtime/scheduler'
import { startOffload, type OffloadWire } from '../main/devices/offload-wire'
import { buildToolset, buildWorkerToolset, HAND_FILE_TOOLS } from '../main/runtime/toolset'
import { getDevicesService } from '../main/devices/service'
import type { AppControlDeps } from '../main/tools/app-control'
import { registryInvoker } from '../main/tools/app-actions'
import { DiskHealth } from '../main/disk-health'
import { DiskWatch } from '../main/disk-watch'
import { wireDecisions } from '../main/decisions'
import { Secrets } from '../main/secrets'
import { SettingsStore } from '../main/settings'
import { EVENTS } from '../shared/channels'
import { WORKER_EVENTS } from '../shared/workers-channels'

const WORKERS_CHANGED = WORKER_EVENTS.changed
import { loadIdentity } from '../main/devices/identity'
import { routeLate } from '../main/devices/device-tools'
import { findChromium, HeadlessBrowser } from './browser'
import { headlessFacts } from './devices'
import { WHATSAPP_WORKER, whatsappWorkerInput } from './whatsapp'
import { readConfig } from './node-config'
import { relayTool, type RelayTarget } from './relay-tool'
import { FileKeyCipher } from './file-cipher'
import { startPresence } from '../main/presence/start'
import type { CalendarReader } from '../main/tools/calendar'
import { setWakeups, WakeupService } from '../main/wakeups/service'
import { WAKEUP_RPC } from '../shared/wakeups-channels'
import { getDevicesHost } from '../main/devices/service'

/** What a headless node can do on its own device. Device commands (protocol s5.2) plug in through these. */
export interface DeviceActions {
  /** Open a web address for the person. A server has no screen; the node server routes it to the origin device. */
  openUrl(url: string): Promise<string> | string
  /** Show a notification for the person. */
  notify(title: string, body: string): void
}

export interface HeadlessOptions {
  dataDir: string
  /** Where the bundled node_modules live (the Claude Agent SDK is resolved from here). */
  appDir: string
  version: string
  /** Device commands; the default logs and says there is no screen here. */
  actions?: Partial<DeviceActions>
  /** Extra tools (tests). */
  extraTools?: Tool[]
  /** Skip the background memory and routine timers (tests that only run one turn). */
  quiet?: boolean
  /** Use this Chromium for the browser tools; null for none. Default: whatever findChromium() finds. */
  chromium?: string | null
  /** Overrides how providers are made (tests point it at a local fake). */
  providerFactory?: ConstructorParameters<typeof Runner>[0]['providerFactory']
}

export type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

/** Every app-contract handler by channel, plus the events the window would get. */
export class HandlerTable implements IpcMainLike {
  readonly handlers = new Map<string, IpcHandler>()
  private readonly listeners = new Set<(channel: string, payload: unknown) => void>()

  handle(channel: string, listener: IpcHandler): void {
    this.handlers.set(channel, listener)
  }

  /** Calls a handler like the renderer would. The event carries the calling device for logging. */
  async invoke(channel: string, args: unknown[], caller = 'local'): Promise<unknown> {
    const handler = this.handlers.get(channel)
    if (handler === undefined) throw new Error(`No handler for ${channel}`)
    return handler({ sender: { id: -1 }, caller }, ...args)
  }

  onEvent(listener: (channel: string, payload: unknown) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  broadcast(channel: string, payload?: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(channel, payload)
      } catch {
        // One bad listener must not stop the others.
      }
    }
  }
}

export interface HeadlessRuntime {
  acts: ActsForMe
  dataDir: string
  logger: Logger
  store: Store
  settings: SettingsStore
  secrets: Secrets
  /** The Vault (main/vault/store.ts). */
  vault: VaultStore
  accounts: AccountStore
  /** The engines of the person's plans: whether each login still works (main/runtime/cli-host.ts). */
  cli: CliHost
  account: AccountService
  runner: Runner
  helpers: HelperManager
  scheduler: Scheduler
  memory: MemoryService
  apps: AppsService
  learned: LearnedStore
  /** Turn leases: a turn or helper cut off by a crash or a restart resumes, and failover between brains. */
  leases: TurnLeases
  /** What devices/attach.ts needs from the runtime (shared tools, notes back to a chat, cards for other brains). */
  devicesHooks: Pick<DevicesSyncDeps, 'leases' | 'localTools' | 'shareGroups' | 'preferred' | 'noteBack' | 'context'>
  /** The per-account rules file, for the devices bundle. */
  connectedApps: ConnectedAppsFile
  /** Background workers (agent-written scripts kept running) and the router that hands their events to routines. */
  supervisor: Supervisor
  /** The main agent's toolset: what this node lends to the agents on other devices (shared device tools, s11). */
  mainTools: Tool[]
  /** Token allow-list shared by show_media and the device byte-fetch route. */
  shownMedia: ShownMedia
  /** The node's own headless browser, or null when this machine has no Chromium. */
  browser: HeadlessBrowser | null
  /** The app contract by channel, for tests and local calls. */
  ipc: HandlerTable
  /** The same handlers in the devices registry, so the node server serves them over /v1/rpc (devices/rpc.ts). */
  registry: HandlerRegistry
  /** Where more handlers register (Settings > Devices channels): recorded in both. */
  ipcMain: IpcMainLike
  /** Replaced by the node server once it runs (device commands to the origin device). */
  receivePhoneWhatsAppMessage(deviceId: string, value: unknown): Promise<true>
  actions: DeviceActions
  /** True while any chat has a turn running. */
  busy(): boolean
  /** This node's own disk (27 Nov 2026): a full drive takes it out of the answer order instead of failing silently. */
  disk: DiskHealth
  /** Reads and watches that disk; also the place a full-disk write failure is reported. */
  diskWatch: DiskWatch
  /** Run this first when the runtime stops (the devices sync). */
  onStop(fn: () => void | Promise<void>): void
  /** Stop timers, wait for running turns and helpers (up to `graceMs`), close the database. */
  stop(graceMs?: number): Promise<void>
}

const NO_SCREEN = 'This device has no screen, so nothing was opened here.'

/** Browser tools stay in the list (so prompts and helpers keep their shape) but say plainly they are absent. */
function markNoBrowser(tools: Tool[]): Tool[] {
  return tools.map((tool) =>
    tool.spec.name.startsWith('browser_')
      ? { ...tool, spec: { ...tool.spec, description: `Not available on this device (no browser here). ${tool.spec.description}` } }
      : tool,
  )
}

export async function startHeadlessRuntime(options: HeadlessOptions): Promise<HeadlessRuntime> {
  const dir = options.dataDir
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const logger = new Logger(join(dir, 'logs'))
  const ipc = new HandlerTable()
  registerLocationControl(ipc, () => devicesState.sync?.tools ?? null)
  const registry = new HandlerRegistry()
  const ipcMain = recordHandlers(ipc, registry)
  const broadcast = (channel: string, payload?: unknown): void => ipc.broadcast(channel, payload)

  const actions: DeviceActions = {
    openUrl: options.actions?.openUrl ?? ((url) => {
      logger.info('open_url with no screen', { host: safeHost(url) })
      return NO_SCREEN
    }),
    notify: options.actions?.notify ?? ((title) => logger.info('Notification', { title })),
  }

  const store = new Store(join(dir, 'agent.db'), () => appClock.now())
  // As on the computer: big reads run in worker threads. Without this every query held the node's one thread (23 Dec 2026).
  store.startReader({ log: (line, detail) => logger.warn(line, detail) })
  watchOsClock()
  const settings = new SettingsStore(join(dir, 'settings.json'))
  const secrets = new Secrets(join(dir, 'secrets'), new FileKeyCipher(join(dir, 'secrets.key')))
  // The Vault, as on the computer: its own encrypted file here, filled from a brain through the bundle.
  const vault = new VaultStore(secrets)
  // Fast decisions (main/decisions): off until turned on in Settings; reuses the Gemini key this node already holds.
  const decisions = wireDecisions({
    settings: () => settings.get(),
    secrets,
    complete: () => (system, prompt, signal) => theRunner.oneShot(system, prompt, signal),
    events: () => workers,
    log: (message, fields) => logger.info(message, fields),
  })
  setVaultRedactor((text) => vault.redact(text))
  vault.onChange(() => broadcast(VAULT_EVENTS.changed, null))
  migrateLegacyAccount(settings, secrets)
  const accounts = new AccountStore(settings, secrets, undefined, (id) => cliHost.forgetAccount(id))
  const brainLocks = new FileBrainLocks(join(dir, 'brain-locks.json'))
  const account = new AccountService(store, settings, secrets)
  const disposeStore = store.onChange(() => account.nudge())
  const filePicks = new Set<string>()

  // This node's own disk (27 Nov 2026: the drive filled up, every message from the phone failed with ENOSPC, and the
  // phone kept trying this computer). Watched every couple of minutes and at once when a write fails: below the line
  // it stops taking new work and says so, once, and its devices hear it and move to the next brain in the order.
  const disk = new DiskHealth({ name: () => settings.get().deviceName?.trim() || 'This node' })
  const diskWatch = new DiskWatch({
    health: disk,
    path: () => dir,
    notify: (title, body) => actions.notify(title, body),
    note: (text) => void store.upsert('chat_item', { kind: 'notice', text, meta: JSON.stringify({ diskHealth: true }) }).catch(() => undefined),
    log: (line, detail) => logger.warn(line, detail),
  })
  store.setDiskFullHandler((error) => diskWatch.writeFailed(error))
  diskWatch.start()

  const environment = hostEnvironment()
  if (options.quiet !== true) void environment.scan().catch(() => undefined)
  logger.info('Starting headless node', { version: options.version, platform: process.platform })

  const learned = new LearnedStore(join(dir, 'learned-apps.json'))
  const connectedApps = new ConnectedAppsFile(join(dir, 'connected-apps.json'))
  const apps = new AppsService({
    secrets,
    file: connectedApps,
    learned,
    profiles: new ProfileStore(join(dir, 'profiles.json')),
    openExternal: async (url) => {
      await actions.openUrl(url)
    },
  })
  const learnedNames = (): Record<string, string> => Object.fromEntries(learned.apps().map((a) => [a.id, a.name]))
  const chromium = options.chromium === undefined ? findChromium() : options.chromium
  const browser = chromium === null
    ? null
    : new HeadlessBrowser({ dir: join(dir, 'browser'), executable: chromium, log: (message, detail) => logger.info(message, detail) })
  logger.info('Browser', { available: browser === null ? 0 : 1 })
  const browserVault = new BrowserVault(vault, (message, detail) => logger.info(message, detail))
  browser?.setVault(browserVault)
  // With a browser the tools are the desktop's own; without one they stay listed and say so.
  const browserTools = (tools: Tool[]): Tool[] => (browser === null ? markNoBrowser(tools) : tools)
  const browserDep = browser === null ? {} : { browser }

  // Fetching through the person's other computers (relay.fetch on them), for sites that block this server.
  const devicesDir = join(dir, 'devices')
  let selfId = ''
  const relay = relayTool({
    secrets,
    selfId: () => (selfId ||= loadIdentity(devicesDir).nodeId),
    facts: () => {
      const identity = loadIdentity(devicesDir)
      return headlessFacts(readConfig(dir).name, options.version, readConfig(dir).publicUrls, identity.fp)
    },
    targets: async () => {
      const rows = (await store.list('device')).filter((row) => !row.revoked && (row.roles.includes('brain') || row.roles.includes('hands')))
      const found: Array<RelayTarget & { priority: number }> = rows.map((row) => ({ id: row.id, name: row.name, urls: row.urls, fp: row.fp, priority: row.priority, pairedAt: row.pairedAt }))
      for (const brain of readConfig(dir).brains) if (!found.some((t) => t.id === brain.id)) found.push(brain)
      return found.sort((a, b) => compareDeviceOrder(a, b))
    },
  })
  const nodeTools = [relay, ...(options.extraTools ?? [])]

  const factory =
    options.providerFactory ??
    ((current: ReturnType<SettingsStore['get']>, key: string): ReturnType<typeof providerFor> =>
      providerFor({ provider: current.provider, key, baseUrl: current.baseUrl.trim() || undefined, allowHttp: current.allowHttp }))
  const cliHost = new CliHost(join(dir, 'cli'), () => settings.get(), options.appDir)
  // Late-bound: the runner needs the tools, the tools need the helpers, the helpers deliver to the runner.
  let runner: Runner | null = null
  // A project agent the main agent hands work to shows as a helper row in the main chat, with the project's icon.
  // Devices (s12): helpers, project chats and routines placed on another brain (devices/offload-wire.ts).
  let offloadWire: OffloadWire | null = null
  const projectAgents = new ProjectAgentRows({
    store,
    state: (chat) => {
      const local = runner?.state(chat) ?? { running: false, waiting: [] }
      return offloadWire?.state(local, chat) ?? local
    },
    changed: () => broadcast(EVENTS.chat, { type: 'chat_changed' }),
  })
  let memory: MemoryService | null = null
  const notify = (title: string, body: string): void => actions.notify(title, body)

  // Background workers (docs/workers-and-triggers.md): a server is a good home for them. Their events go to the
  // router, which hands them to each event routine's desk.
  const workers = new WorkerStore(join(dir, 'workers'))
  let eventRouter: EventRouter | null = null
  const workerNotice = async (text: string): Promise<void> => {
    try {
      await store.upsert('chat_item', { kind: 'notice', text, meta: JSON.stringify({ workers: true }) })
      broadcast(EVENTS.chat, { type: 'chat_changed' })
    } catch {
      // The log and the notification still have it.
    }
  }
  const supervisor = new Supervisor({
    store: workers,
    spawn: spawnWorker,
    secrets,
    killTree,
    killLeftover,
    onEvent: (event) => {
      void eventRouter?.offer(event)
    },
    onFailing: (worker) => {
      logger.warn('Worker failing', { id: worker.id })
      notify(`${worker.name} keeps failing`, worker.lastError || 'It stopped too often.')
      void workerNotice(`Worker "${worker.name}" keeps failing and was stopped: ${worker.lastError || 'it exited too often'}. Restart it on the Routines page, Workers.`)
    },
    onChange: () => broadcast(WORKERS_CHANGED, null),
  })
  const workerDeps = { store: workers, supervisor }
  const leases = new TurnLeases({
    store,
    selfId: () => devicesState.sync?.selfId() ?? store.deviceId,
    ownIds: () => ownBrainIds(store),
    resumeTurn: (chat, id, note) => runner?.resumeTurn(chat, id, note),
    resumeJob: async (id, note) => {
      await helpers.push(id, note)
    },
    lost: (lease) => {
      // Another brain carries it on and tells its creator when it ends: this brain lets go without a notice.
      if (lease.kind === 'job') void helpers.letGo(lease.messageId)
      else runner?.stop(lease.chatId)
    },
  })
  const deviceHub = (): NonNullable<typeof devicesState.sync>['tools'] | null => devicesState.sync?.tools ?? null
  ipc.handle(WATCHDOG_NOTICE, async (_event, target) => {
    if (typeof target !== 'string' || target === '') throw new Error('A paired notification target is required.')
    const hub = deviceHub()
    if (hub === null) throw new Error('Devices is off.')
    const result = await hub.call(target, 'notify_user', {
      title: 'Impetix agent restarted',
      body: 'The server restarted the agent after its health check failed for two minutes.',
    })
    if (!result.ok && result.state !== 'waiting') throw new Error(result.text)
  })
  // The node's own controls as tools (tools/app-control.ts): Devices (once started) and Settings. No self update here.
  const appControl: AppControlDeps = { devices: () => getDevicesService(), links: () => devicesState.sync?.replicator.status() ?? [], settings, invoker: () => registryInvoker(registry) }
  // Recordings a linked device's mic makes here are written to disk as they happen (recordings/store.ts).
  const shownMedia = new ShownMedia(join(dir, 'shown-media.json'))
  const media = { show: (path: string) => shownMedia.show(path), selfId: () => devicesState.sync?.selfId() ?? '', origin: (chat: string) => latestOrigin(store, chat) }
  const antigravityMedia = createAntigravityMedia({
    homes: () => settings.get().accounts.filter((account) => account.kind === 'antigravity').map((account) => cliHost.entry('antigravity', account.id)),
    log: (message, fields) => logger.info(message, fields),
  })
  let voice: VoiceService | null = null
  const mediaDescribe = {
    antigravity: antigravityMedia,
    geminiDescribe: (bytes: Buffer, mime: string, prompt: string, signal?: AbortSignal) =>
      voice === null ? Promise.resolve(null) : voice.describeMediaWithGemini(bytes, mime, prompt, signal),
    transcriptionProvider: () => settings.get().transcriptionProvider,
    groqKey: () => vaultGroqKey(vault),
    groqModel: () => settings.get().groqModel,
    log: (message: string, fields: Record<string, unknown>) => logger.info(message, fields),
  }
  const voiceNotes = () => voice
  const recordings = new Recordings({ root: join(dir, 'voice-notes', 'recordings'), log: (message, fields) => logger.info(message, fields) })
  // calendar_events reads the presence calendar cache, started below.
  let presenceCalendar: CalendarReader | null = null
  const gitKv = { get: (key: string) => store.localValue(key), set: (key: string, value: string) => store.setLocalValue(key, value) }
  const workerToolList = guardTools([
    ...browserTools(buildWorkerToolset({
      media,
      mediaDescribe,
      git: { kv: gitKv, hook: () => gitHook },
        voiceNotes,
      appControl, store, settings, ...browserDep, deviceHub,
      agentName: () => settings.get().agentName,
      environment, apps, learned, workers: workerDeps, vault, browserVault, recordings,
      calendar: () => presenceCalendar,
      decisions: () => decisions.service,
    })),
    ...nodeTools,
  ], vault)
  // Settings > Git: a run's work in a git repo on this machine is committed and pushed when it ends. Off by default.
  let gitVault: { at: number; hashes: VaultHashes } | null = null
  const gitHook = new RunGitHook({
    settings: () => settings.get(),
    kv: gitKv,
    vault: () => {
      const at = vault.changedAt()
      if (gitVault === null || gitVault.at !== at) gitVault = { at, hashes: vaultHashesOf(vault.redactions().map((entry) => entry.needle)) }
      return gitVault.hashes
    },
    log: (line) => logger.info(line),
  })
  const acts: ActsForMe = new ActsForMe({
    store, settings,
    decide: async (id, decision, by) => { if (runner === null) throw new Error('Agent is starting'); await runner.decide(id, decision, by) },
    answerQuestion: async (id, answer, by) => { if (runner === null) throw new Error('Agent is starting'); await runner.answer(id, answer, by) },
    postToMain: async (text) => { await runner?.receive(MAIN_CHAT, text, { from: 'system', name: 'Approvals', chat: '' }) },
    tellAsker: async (row, text) => {
      const meta = JSON.parse(row.meta) as Record<string, unknown>
      if (typeof meta['helper'] === 'string') {
        const id = meta['helper']
        if (helpers.live().some((helper) => helper.id === id)) await helpers.steer(id, text)
        else await helpers.push(id, text)
        return
      }
      await runner?.deliver(text, typeof meta['chat'] === 'string' ? meta['chat'] : MAIN_CHAT)
    },
    setSettings: async (patch) => { settings.save(patch) },
    hasWaiter: (id) => (runner?.hasCardWaiter(id) ?? false) || helpers.hasCardWaiter(id),
    liveHelpers: () => new Set(helpers.live().map((h) => h.id)),
    chatRunning: (chat) => runner?.state(chat).running ?? false,
    placedElsewhere: (meta) => typeof meta['device'] === 'string' && meta['device'] !== '',
    needsYou: (id, chat, summary) => {
      broadcast(EVENTS.chat, { type: 'needs_you', itemId: id, chat })
      notify('Needs you', summary)
    },
    changed: () => broadcast(EVENTS.chat, { type: 'chat_changed' }),
  })
  const helpers: HelperManager = new HelperManager({
    acts,
    // His devices and that a helper acts on them too (devices/device-tools.ts reachLine).
    devicesLine: async () => (await devicesState.sync?.tools.reachLine()) ?? '',
    git: gitHook,
    leases,
    store,
    cli: cliHost,
    settings,
    secrets,
    providerFactory: factory,
    workerTools: workerToolList,
    deliver: async (note, chat) => {
      if (runner !== null) await runner.deliver(note, chat)
    },
    platform: process.platform,
    emit: (event) => broadcast(EVENTS.chat, event),
    notify,
    profiles: apps.profiles,
    learnedNames,
    allowFiles: (paths) => {
      for (const path of paths) filePicks.add(path)
    },
    givenAttachmentRoots: () => [join(dir, 'attachments'), join(dir, 'voice-notes', 'pending-takes')],
    hisTools: () => tools.filter((tool) => HAND_FILE_TOOLS.has(tool.spec.name)),
  })
  // Where he is, on every message he sends (presence/presence.ts). No window and no keyboard here: no focus or idle.
  const presenceHandle = startPresence({
    store,
    dataDir: dir,
    apps: options.quiet === true ? null : { activeAccounts: (list) => apps.activeAccounts(list), backend: () => apps.backend(), rulesFor: (id) => connectedApps.rulesFor(id) },
    selfId: () => devicesState.sync?.selfId() ?? '',
    server: true,
    emitEvent: (input) => {
      const stored = workers.addEvent(input.source, input)
      if (stored !== null) void eventRouter?.offer(stored)
    },
    log: (message, detail) => logger.info(message, detail),
  })
  const presence = presenceHandle.presence
  presenceCalendar = presenceHandle.calendar
  // Wake-ups (main/wakeups): a server never rings itself; it books and fires them, and tells the linked devices.
  const wakeups = new WakeupService({
    store,
    onChange: (listener) => store.onChange(listener),
    selfId: () => devicesState.sync?.selfId() ?? '',
    selfName: () => settings.get().deviceName,
    selfRings: () => false,
    devices: async () => (await store.list('device')).filter((d) => !d.revoked).map((d) => ({ id: d.id, name: d.name, kind: d.kind })),
    settings: () => ({ snoozeMinutes: settings.get().wakeupSnoozeMinutes, quietHours: settings.get().wakeupQuietHours }),
    broadcast: (snapshot) => getDevicesHost()?.emit(null, WAKEUP_RPC.changed, snapshot),
    emitEvent: (input) => {
      const stored = workers.addEvent(input.source, input)
      if (stored !== null) void eventRouter?.offer(stored)
    },
    log: (message, detail) => logger.info(message, detail),
  })
  setWakeups(wakeups)
  wakeups.start()
  const tools = guardTools(browserTools([
    ...buildToolset({
      media,
      mediaDescribe,
      voiceNotes,
      cards: { waiting: () => acts.waiting(), answer: (args) => acts.answer(args) },
      git: { kv: gitKv, hook: () => gitHook },
      appControl,
      presence,
      store,
      settings,
      ...browserDep,
      filePicks,
      agentName: () => settings.get().agentName,
      helpers,
        environment,
      apps,
      learned,
      searchChats: async (query, limit) => (memory === null ? [] : memory.searchChats(query, limit)),
      deviceHub,
      workers: workerDeps,
      vault,
      browserVault,
      recordings,
      calendar: () => presenceCalendar,
      decisions: () => decisions.service,
      devices: {
        selfId: () => devicesState.sync?.selfId() ?? '',
        commands: () => devicesState.sync?.commands ?? null,
        transfers: () => devicesState.sync?.transfers ?? null,
        resolveTarget: async (ref, chat) => devicesState.sync?.tools.resolveFileTarget(ref, chat) ?? { error: 'Devices is off.' },
        sendFile: async (path, target, name, chat) => (await devicesState.sync?.tools.sendFile(path, target, name, chat)) ?? { text: 'Transfers are unavailable while Devices is off.' },
        pullFile: async (target, remotePath, saveTo, name, chat) => (await devicesState.sync?.tools.pullFile(target, remotePath, saveTo, name, chat)) ?? { text: 'Transfers are unavailable while Devices is off.' },
        // No screen here: a link the person should see goes to the device they asked from (device commands).
        openLocal: (url) => {
          void actions.openUrl(url)
        },
      },
      projects: {
        agents: projectAgents,
        post: async (chat, text, via) => {
          if ((await offloadWire?.forward(chat, text, via)) === true) return
          if (runner !== null) await runner.receive(chat, text, via)
        },
        place: async (chat, project, brief, device) => offloadWire?.placeChat(chat, project, brief, device),
        state: (chat) => runner?.state(chat) ?? { running: false, waiting: [] },
        agentName: () => settings.get().agentName,
        profiles: () => apps.profiles.all(),
        accounts: () => accounts.all(),
        open: (projectId) => broadcast(EVENTS.route, { view: 'project', id: projectId }),
        // No image library without Electron: a picture icon falls back to the glyph.
        imageIcon: async () => null,
      },
    }),
    ...nodeTools,
  ]), vault)
  eventRouter = new EventRouter({
    store,
    workers,
    desk: helpers,
    triage: decisions.triage,
    maxRuns: () => settings.get().routinesAtOnce,
    onChange: () => broadcast(WORKERS_CHANGED, null),
    workerName: (id) => {
      try {
        return workers.manifest(id)?.name ?? id
      } catch {
        return id
      }
    },
    onFailed: (trigger, why) => {
      notify(`Routine could not run: ${trigger.name}`, why.slice(0, 200))
      void workerNotice(`Routine "${trigger.name}" could not hand its events to its desk: ${why.slice(0, 300)}. Its events are kept as failed; Run now on the Routines page tries them again.`)
    },
  })
  const router = eventRouter
  watchHolds({
    store,
    helpers: () => helpers.live().map((each) => each.id).filter((id) => !helpers.isPlacedElsewhere(id)),
    steer: (id, text) => helpers.steer(id, text),
    chats: () => runner?.states().filter((each) => each.running).map((each) => each.chat) ?? [],
    deliver: async (text, chat) => { await runner?.deliver(text, chat) },
  })
  const theRunner = new Runner({
    acts,
    git: gitHook,
    devices: {
      leases,
      shellFor: (chat) => offloadWire?.shellFor(chat),
      selfOrigin: () => devicesState.sync?.selfOrigin() ?? null,
      originLine: async (chat) => (await devicesState.sync?.originLine(chat)) ?? '',
      devicesLine: async () => (await devicesState.sync?.tools.reachLine()) ?? '',
    },
    presence,
    local: { get: (key) => store.localValue(key), set: (key, value) => store.setLocalValue(key, value) },
    store,
    settings,
    secrets,
    tools,
    helpers,
    cli: cliHost,
    openUrl: (url) => {
      void actions.openUrl(url)
    },
    locks: brainLocks,
    profiles: () => ({ profiles: apps.profiles.all(), learnedNames: learnedNames() }),
    environment: () => environment.current(),
    providerFactory: factory,
    notify,
    notifyCard: (_itemId, title, body) => notify(title, body),
    emit: (event) => broadcast(EVENTS.chat, event),
    // Nobody is looking at a server: every card that needs the person may notify.
    isFocused: () => false,
    allowFiles: (paths) => {
      for (const path of paths) filePicks.add(path)
    },
  })
  runner = theRunner
  const actsSweep = setInterval(() => { void acts.sweep().catch(() => undefined) }, 60_000)
  actsSweep.unref()
  void acts.sweep().catch(() => undefined)

  const wire = startOffload({
    store,
    helpers,
    settings,
    secrets,
    providerFactory: factory,
    cli: cliHost,
    runner: () => runner,
    kind: 'server',
    name: () => readConfig(dir).name,
    browser: () => browser !== null,
    emitChat: (event) => broadcast(EVENTS.chat, event),
    log: (message, detail) => logger.info(message, detail),
  })
  offloadWire = wire

  try {
    await adoptEarlierChats(store, store.deletedIds('project').has(EARLIER_CHATS_PROJECT))
  } catch {
    // The chats are still in the store; they are adopted on a later start.
  }
  try {
    await theRunner.restore()
  } catch {
    // Startup repair is best effort.
  }
  // What a crash or a restart cut off runs again, once (runtime/turns.ts). With Devices on, the failover side is set
  // by devices/attach.ts and the recovery waits for one replication pass first.
  // Leases are recovered once the node's Devices side is up (headless/devices.ts), so the turns it ran under its
  // device id are found as its own and a peer's takeover is seen first.
  void projectAgents.restore().catch(() => undefined)
  // Events that arrived while the node was down (or were cut short) go to their routines now.
  if (options.quiet !== true) await router.start().catch((error: unknown) => logger.warn('Event router did not start', { message: error instanceof Error ? error.message : String(error) }))

  const chatIndex = new ChatIndex(join(dir, 'chat-search.db'))
  const upkeep = new UpkeepFile(join(dir, 'memory-upkeep.json'))
  try {
    await ensureDailyRoutine(store, {
      dailyAt: settings.get().dailyMemoryAt,
      lastReport: upkeep.read().report,
      deleted: store.deletedIds('trigger').has(MEMORY_DAILY_ROUTINE),
    })
  } catch {
    // Without the row the pass simply does not run on its own.
  }
  const complete = (system: string, prompt: string, signal?: AbortSignal): Promise<string> =>
    theRunner.oneShot(system, prompt, signal)
  const theMemory = new MemoryService({
    store,
    index: chatIndex,
    upkeep,
    complete,
    forgetSession: (thread) => cliHost.forget(thread),
    emitChat: () => broadcast(EVENTS.chat, { type: 'chat_changed' }),
    dailyAt: () => dailyRoutineSlot(store),
    onDaily: (report) => recordDailyRun(store, report),
    claimDaily: (day) => wire.claimDaily(day),
    log: (message, detail) => logger.info(message, detail),
  })
  memory = theMemory
  const memoryTidy = new MemoryTidy({
    store,
    complete,
    upkeep,
    file: new TidyFile(join(dir, 'memory-tidy.json')),
    log: (message, detail) => logger.info(message, detail),
  })
  registerMemoryIpc({ ipcMain, service: theMemory, store, log: (message, detail) => logger.info(message, detail), tidy: memoryTidy })
  registerMemoryHistoryIpc(ipcMain, store)
  if (options.quiet !== true) {
    void theMemory.restore().catch(() => undefined)
    theMemory.start()
  }

  const scheduler = new Scheduler({
    store,
    runner: theRunner,
    notifyRoutine: (_triggerId, name, result) => {
      notify(`Routine finished: ${name}`, result)
      return true
    },
    runBuiltin: async (trigger) => {
      if (trigger.builtin !== MEMORY_DAILY_ROUTINE) throw new Error('That routine cannot run here.')
      return { text: resultLine(await theMemory.runNow()), waiting: false }
    },
    runEvent: async (trigger) => router.runNow(trigger),
    claim: async (trigger, slotKey) => (await wire.claimRoutine(trigger, slotKey)) ?? false,
    precheck: decisions.precheck,
    maxRoutines: () => settings.get().routineRunsAtOnce,
  })
  if (options.quiet !== true) {
    scheduler.start()
    // Workers come back on every start; each catches up from its cursor on what it missed.
    supervisor.start()
  }
  registerWorkersIpc(ipcMain, { store: workers, supervisor, openPath: async () => '' })
  registerVaultIpc(ipcMain, { vault, approveAuthenticatorEnrollment: (summary, details, deviceId) => theRunner.approveAuthenticatorEnrollment(summary, details, deviceId) })

  // Voice: a paired phone with no Google key of its own gets a one-use Live token from the key the bundle brought
  // here, and its call lands in this chat. Live calls held on this node itself need a screen, so none start here.
  voice = new VoiceService({
    noteDevice: () => getDevicesHost()?.self().id ?? '',
    // The Vault's backup voice keys: when one key runs out of allowance the next note speaks with the next key.
    backupKeys: () => vaultBackupKeys(vault),
    groqKey: () => vaultGroqKey(vault),
    antigravity: antigravityMedia,
    log: (message, fields) => logger.info(message, fields),
    remoteNoteAudio: (file) => peerNoteAudio(store!, file),
    remoteNoteLive: (file, from) => peerNoteLive(store!, file, from),
    secrets,
    settings,
    store,
    runner: theRunner,
    emit: (event) => broadcast(EVENTS.voiceCall, event),
    noteStream: (event) => broadcast(EVENTS.voiceNote, event),
    platform: process.platform,
    notesDir: join(dir, 'voice-notes'),
    recordings,
  })
  // A recording a linked device was making when this node stopped is finished from disk, and old audio goes.
  if (options.quiet !== true) {
    const noticeStore = store
    startRecordingsUpkeep({
      recordings,
      keep: () => settings.get().recordingAudioKeep,
      transcribe: () => (voice.canTranscribe() ? (pcm, signal) => voice.transcribe(pcm, { signal }) : null),
      notify: async (notice) => {
        await noticeStore.upsert('chat_item', { kind: 'notice', text: recoveredNoticeText(notice), meta: JSON.stringify({ ...chatTag(notice.chat ?? MAIN_CHAT), recording: notice.id }) })
        broadcast(EVENTS.chat, { type: 'chat_changed', ...chatTag(notice.chat ?? MAIN_CHAT) })
      },
      log: (message, fields) => logger.info(message, fields),
    })
  }
  // Instant send (dictation/instant.ts, the same code the desktop app runs): a phone's dictated message is in the chat at
  // once, its whole take is written down here in one pass, and the agent's turn starts when the clean text lands.
  const takeBatch = createTakeBatch({
    voice: { transcribe: (pcm, options) => voice.transcribe(pcm, { ...options, phoneTake: true }) },
    // His two languages, English and isiZulu, in front of whatever this machine reports: a node has no microphone, so
    // the phone's own list is all it would otherwise have to go on (11 Dec 2026).
    languages: () => speechLanguages(['en-ZA', 'zu-ZA'], Intl.DateTimeFormat().resolvedOptions().locale),
    vocabulary: async () => vocabularyFrom(await store.list('memory')),
    extraWords: async () => {
      const own = [settings.get().userName, settings.get().agentName].filter((name) => name.trim() !== '' && name !== DEFAULT_SETTINGS.agentName)
      return [...own, ...dictationWordsFromProjects(await store.list('project')).slice(0, 30)]
    },
    log: (message, fields) => logger.info(message, fields),
  })
  const instant = createInstantSend({
    dir,
    batch: (pcm, signal, extra) => takeBatch(pcm, signal, undefined, extra),
    runner: () => theRunner,
    // A phone's take is kept like a recording, so it can be written down again after a bad pass (11 Dec 2026).
    keepAudio: (pcm) => recordings.keepPhoneAudio(pcm),
    log: (message, fields) => logger.info(message, fields),
  })
  void instant.resume().then((count) => (count > 0 ? logger.info('Dictation takes resumed', { count }) : undefined))
  // A linked phone's call hands its work to the main agent, a project chat or a helper here (main/voice/handoff.ts).
  const callStore = store
  const callRunner = theRunner
  const callHelpers = helpers
  const callFeed = new HelperFeed({ store: callStore, emit: () => undefined })
  registerVoiceIpc(voice, ipcMain, {
    store: callStore,
    send: (text, chat, origin, via) => callRunner.send(text, [], chat, origin as never, via),
    steer: (id, message) => callHelpers.steer(id, message),
    cards: () => callFeed.snapshot(),
    state: (chat) => callRunner.state(chat),
    agentName: () => settings.get().agentName,
    delegated: (chat, project, brief) => projectAgents.delegated(chat, project, brief),
  }, (pcm, extra) => {
    // A linked phone's recording gets the phone's names and languages in front of this node's own: one pass over the whole take.
    void recordings.keepPhoneAudio(pcm)
    // The pass over a whole take gets passLimitMs (a long note is not cut at 100 s); the agent's turn keeps its own cap.
    return takeBatch(pcm, AbortSignal.timeout(passLimitMs(pcm.length)), undefined, extra)
  }, (input) => instant.takeAudio(input), takePiecesOf(instant))

  const disposeIpc = registerIpc({
    acts,
    // No microphone on this node: a phone's take arrives by voice.takeAudio, the desktop's hand-off never applies.
    instant: {
      handOff: () => null,
      accept: async (input) => void (await instant.queue.accept(input)),
      keepFinal: (id, final) => void instant.takeFinals.set(id, final),
      attachedTake: (attachments) => instant.queue.attachedTake(attachments),
    },
    recordings,
    store,
    settings,
    secrets,
    accounts,
    account,
    chat: wire.wrapRunner(theRunner),
    routines: scheduler,
    helpers,
    ipcMain,
    windows: { minimize: () => undefined, toggleMaximize: () => undefined, close: () => undefined, isMaximized: () => false },
    broadcast,
    shell: {
      openExternal: async (url) => {
        await actions.openUrl(url)
      },
      showItemInFolder: () => undefined,
    },
    environment,
    apps,
    pasted: {
      save: async (name, mime, bytes) => {
        const saved = savePastedFile(join(dir, 'attachments'), name, mime, bytes)
        filePicks.add(saved.path)
        return saved
      },
      clipboardFiles: async () => [],
    },
    systemInfo: { platform: process.platform, arch: process.arch, hostname: osHostname(), appVersion: options.version },
  })

  const busy = (): boolean => theRunner.state().running
  let stopped = false
  const stopHooks: Array<() => void | Promise<void>> = []

  return {
    acts,
    dataDir: dir,
    disk,
    diskWatch,
    logger,
    store,
    settings,
    secrets,
    vault,
    accounts,
    cli: cliHost,
    account,
    runner: theRunner,
    helpers,
    scheduler,
    memory: theMemory,
    apps,
    learned,
    browser,
    mainTools: tools,
    shownMedia,
    supervisor,
    leases,
    devicesHooks: {
      leases,
      localTools: () => workerToolList,
      shareGroups: () => settings.get().devicesShareGroups,
      preferred: () => settings.get().devicesPreferred,
      // A late device result goes only to the run that asked for it (devices/device-tools.ts routeLate).
      noteBack: async (chat, text, owner) => {
        await routeLate({ deliver: (note, where) => theRunner.deliver(note, where, { from: 'system', name: 'Linked device', chat: where }), helper: (id, note) => helpers.lateResult(id, note) }, chat, text, owner)
      },
      context: (chat, signal, owner, request) => theRunner.deviceContext(chat, signal, owner, request),
    },
    connectedApps,
    ipc,
    registry,
    ipcMain,
    async receivePhoneWhatsAppMessage(deviceId, value) {
      const device = await store.get('device', deviceId)
      if (device === null || device.revoked || device.kind !== 'phone' || device.platform !== 'android' || !device.roles.includes('screen')) {
        throw new Error('A linked Android phone is required.')
      }
      if (stopped) throw new Error('The node is stopping.')
      if (value === undefined) return true // Discover this node’s bridge without sending a preview.
      const event = workers.addEvent(WHATSAPP_WORKER, whatsappWorkerInput(deviceId, value))
      if (event !== null) {
        broadcast(WORKERS_CHANGED, null)
        // The persisted worker event survives a restart even if routing has not finished by the ACK.
        void router.offer(event).catch(() => logger.warn('WhatsApp event routing failed', { id: event.id }))
      }
      return true
    },
    actions,
    busy,
    onStop: (fn) => {
      stopHooks.push(fn)
    },
    async stop(graceMs = 20_000): Promise<void> {
      if (stopped) return
      stopped = true
      for (const fn of stopHooks.splice(0)) await Promise.resolve(fn()).catch(() => undefined)
      scheduler.stop()
      presenceHandle.stop()
      wakeups.stop()
      setWakeups(null)
      theMemory.stop()
      router.stop()
      supervisor.stopAll()
      // Let a running turn finish; if it does not in time it is marked interrupted on the next start and resumed.
      const deadline = Date.now() + graceMs
      const working = (): boolean => busy() || helpers.live().length > 0
      while (working() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
      logger.info('Stopping headless node', { stillWorking: working() ? 1 : 0 })
      // Helpers still working stay marked working: the next start ends them and tells their creators (restore).
      helpers.shutdown()
      antigravityMedia.dispose()
      await browser?.close()
      leases.stop()
      wire.stop()
      clearInterval(actsSweep)
      acts.dispose()
      disposeIpc()
      disposeStore()
      theRunner.dispose()
      account.dispose()
      diskWatch.stop()
      chatIndex.close()
      await store.settleReads(2_000)
      store.close()
    },
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}
