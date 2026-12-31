import { parseRequestSource, type RequestSource } from '../../shared/request-source'
import type { Asker } from '../../shared/approval-policy'
import { requestById, requestFor, requestFromMessage } from './request-source'
import type { ApprovalOrigin } from '@agent/core'
import type { ActsForMe } from './acts-for-me'
import { needsHim, isRoutedPending } from '../../shared/card-state'
/**
 * The chat runner: one conversation, one main line (PLAN.md 5.1).
 *
 * It owns the turn rows (the model's own transcript), renders every step into chat rows the UI can
 * show, suspends tools on question and approval cards, and keeps going across a restart: an activity
 * left running becomes "Interrupted", and a card answered later starts a fresh turn with the answer.
 */
import { rowVisibility, turnAudienceMeta } from '../../shared/sender'
import { isCopyRow, onlyCopies, sendScope } from './send-once'
import { createHash, randomUUID } from 'node:crypto'
import { liveCallSection } from './live-calls'
import { existsSync } from 'node:fs'
import {
  AgentLoop,
  MAIN_CHAT,
  attachmentKind,
  NoteBell,
  PROVIDERS,
  ProviderException,
  msgFromJson,
  msgText,
  msgToJson,
  repair,
  trimFit,
  userMsg,
  type AgentEvent,
  type AgentProfileInfo,
  type Attachment,
  type ChatEvent,
  type ChatItem,
  type ChatRunInfo,
  type ChatVisibility,
  type Decision,
  type EnvironmentReport,
  type JsonObject,
  type LlmProvider,
  type Msg,
  type RunState,
  type Settings,
  type Tool,
  type ToolCallBlock,
  type ToolContext,
  type TriggerRow,
  accountById,
  accountsOf,
  failoverIds,
  type AiAccountStatus,
  defaultGoodFor,
  isImageRoutingRefusal,
  isUnsupportedImageRefusal,
  pickModel,
  rosterName,
  type ChatBrain,
} from '@agent/core'

import { keyFor } from '../accounts'
import { listWhere, type DataStore } from './data'
import { CardClosedError, CardDecidedError, CardGoneError, claimCard, claimTap } from './card-claim'
import { liveRuns } from './live-runs'
import { StepBudget, cappedTools } from './budget'
import { chatBrainOf, isBrain, mainBrain, pickBrain, providerForAccount, rosterFor, type Brain, type BrainDeps, type BrainLocks } from './brains'
import type { HelperHost } from './helpers'
import type { CliHost } from './cli-host'
import { projectFolderOf } from './work-folder'
import { FileVisionStores, MemoryVisionStores, VisionRouter, freshImageSession } from './vision'
import type { RunGitHookLike } from './helpers'
import { buildSystemPrompt, type ProjectContext } from './prompt'
import type { CliId } from './cli-agent'
import { quietTapNote } from './openui-prompt'
import { prepareMessage, type PreparedMessage } from './attachment-text'
import { UNTRANSCRIBED_VOICE_NOTE, unusableTranscript } from '../dictation/failure'
import type { PendingTakes } from '../dictation/pending'
import { branchChat, chatOf, chatTag, handoffText, threadFor } from './chat-lines'
import { FIRST_TURN_ROWS, GAP_KINDS, SEEN_ROWS, gapNote } from './gap-note'
import { describeRun, finishRun, runStarted } from './run-detail'
import { viaLabel, type ChatVia } from '../tools/projects'
import { callVia, legacyVia, viaFromMeta, senderOfRow, isOwnMessage, liveFromInput, liveLabel, viaVisibility } from '../../shared/sender'
import { redactSecrets } from '../logger'
import { latestDividerAt, latestDividerId } from '../memory/chats'
import { replyText } from '../notify'
import type { MessageOrigin } from '../devices/types'
import type { LeaseHook } from './turns'
import { MAIN_IDLE_MS, runEnded } from '../browser/run-tabs'
import { promptRulesFor } from './prompt-rules'
import { isInterruptible } from './read-only'
import type { TurnMessages } from './note-tools'
import { forwardProjectTurnEnd, projectEndState } from './project-turn-forward'
import { TASK_CHECK_LOOKBACK, TASK_CHECK_NAME, TASK_CHECK_TEXT, taskCheckDue } from './task-check'

/** The browser owner of a main-agent run: the main thread, a chat of its own, or the routine run. */
export function browserOwnerOf(role: 'main' | 'routine', chat: string): string {
  return role === 'routine' ? 'routine' : chat === MAIN_CHAT ? 'main' : `chat:${chat}`
}

export interface SettingsView {
  get(): Settings
}

export interface SecretsView {
  get(name: string): string | null
}

/** One routine run in flight: its own stop, card, step line and live entry, so runs never touch each other's. */
interface RoutineRunState {
  /** The routine's id (the key in the map too). */
  id: string
  /** Its card in the main chat (routineCardId) and when its step line was last written. */
  cardId: string
  controller: AbortController
  /** Why it was stopped (the card's X, helper_stop, switching it off), or null. */
  stopBy: string | null
  /** True when it posted a question or approval card and ended there. */
  waiting: boolean
  relayed: Set<string>
  live: { step(line: string): void; end(): void } | null
  card: { step: string; stepAt: number; timer: ReturnType<typeof setTimeout> | null } | null
}

/** What a routine run hands back to the scheduler. */
export interface RoutineRunResult {
  /** The final text of the run, or the reason it could not start. */
  text: string
  /** True when it was stopped (its card's X, helper_stop, the routine switched off). */
  stopped?: boolean
  /** True when the routine posted a question or approval card and stopped there. */
  waiting: boolean
  /** True when the run itself failed (no brain, an error), not when it ran and reported a problem. */
  failed?: boolean
  /** True when a decision pre-check found nothing new and the run was skipped; a skipped run notifies no one. */
  skipped?: boolean
}

/**
 * A routine run's card in the main chat (28 Oct 2026: a routine ran with nothing on screen, so he could not see it
 * working). A `helper` row, so the sidebar, the helpers view and a phone show it like any helper: its name, its live
 * step, its result. One row per routine (`rt-<trigger id>`), opened again by each run. It carries `routine` so the
 * helper service never takes it for a helper run of its own.
 */
export const routineCardId = (triggerId: string): string => `rt-${triggerId}`

/** How often a routine's card is rewritten with the step it is on (each write is a row a phone may pull). */
const ROUTINE_STEP_MS = 1_500
/** Who a card decision came from when the caller does not say (this window). */
const THIS_DEVICE = 'this computer'

/**
 * Said at the front of a routine's result when the profile it names is not on this computer (3 Dec 2026): it ran in
 * General, without the accounts it was made for, and the person should hear that instead of wondering why it failed.
 */
function noProfileNote(gone: string): string {
  return gone === '' ? '' : `Ran in General: no profile called "${gone}" on this computer. `
}

/** A stopped routine's result in plain words: "Stopped by switching the routine off." */
function stoppedText(why: string): string {
  const words = why.startsWith('stopped by ') ? `Stopped by ${why.slice('stopped by '.length)}` : `Stopped: ${why}`
  return `${words}.`
}

/** A step left running, as its meta reads inside the stored row (meta is JSON text in the row's JSON). */
const RUNNING_IN_META = '\\"status\\":\\"running\\"'
/**
 * How far back the start-up repair reads every step, whatever its meta looks like (a safety net under the exact
 * match; two days was 17,000 steps and 1.3 s on his data).
 */
const RECENT_STEPS_MS = 2 * 60 * 60 * 1000
/**
 * A message for a chat that has not reached its agent yet (sent while it was busy, or a hand-over not started yet), as
 * its stored row reads: the start-up repair hands each one over, so none is lost to a restart.
 */
const UNDELIVERED_IN_META = '\\"delivered\\":false'
/** The same from builds before 8 Dec 2026, which marked a busy message "route": "pending" while they sorted it. */
const PENDING_ROUTE_IN_META = '\\"route\\":\\"pending\\"'
/** What a message sent while the chat is busy carries until its agent has it (restore reads `delivered`). */
const QUEUED = { queued: true, delivered: false } as const
/** This device's last start (local kv, never synced): the start-up repair looks at steps since then. */
const LAST_START_KEY = 'runner_last_start'

export const WAITING_FOR_USER = 'Waiting for you'

/** Build the provider for the chosen settings, or null when nothing is set up yet. */
export type ProviderFactory = (settings: Settings, apiKey: string) => LlmProvider | null

/** Devices (docs/devices-protocol.md s8), each part optional: turn leases work with Devices off too. */
/**
 * The main chat has one brain answering it at a time (devices/offload-wire.ts). `holder` names that brain when it is
 * another one (null: answer here); `post` sends it a message of his already stored here, by its row id.
 */
export interface MainRoute {
  holder(): Promise<string | null>
  /** `attachments`: his files, as paths on this computer; the holder uses the ones it has and is told where the rest are. */
  post(to: string, rowId: string, text: string, attachments?: Attachment[]): Promise<void>
  /**
   * A card of `chat` decided or answered here while that chat runs on another brain: sent there, so the turn waiting
   * on it goes on there (8 Dec 2026: Ayanda approved on his PC, the server's turn waiting on the card never heard,
   * reported "declined", and the PC started a turn of its own on "the user approved"). True when sent; false when
   * the chat answers here.
   */
  forwardCard?(chat: string, op: 'decide' | 'answer', item: string, value: string, by: string): Promise<boolean>
}

/** How long a send waits to learn who holds the main chat before it just answers here. */
export const MAIN_ROUTE_WAIT_MS = 1_500

/** How long handing a card's decision to the brain running its chat may take before it goes on here instead. */
export const CARD_FORWARD_WAIT_MS = 5_000

/**
 * The same decision or answer, pressed again this soon on the same device, is that press arriving twice (a double
 * tap, a retry over a dropped link): quiet. Later, or from another device, it is said out loud (11 Dec 2026).
 */
export const CARD_REPEAT_QUIET_MS = 8_000

export interface RunnerDevices {
  /** Turn leases: crash resume and failover (runtime/turns.ts). */
  leases?: LeaseHook
  /** This node's own facts, stored as meta.origin on messages typed here. */
  selfOrigin?: () => object | null
  /** The prompt's one line about which device the newest message came from. */
  originLine?: (chat: string) => Promise<string>
  /** The prompt's lines on his linked devices, which are online, and that the agent acts on them (every role). */
  devicesLine?: () => Promise<string>
  /**
   * A project chat another computer placed here works with that computer's commands-and-files choice (the person
   * made it there). Undefined: this computer's own setting.
   */
  shellFor?: (chat: string) => 'always' | 'ask' | 'never' | undefined
}

export interface RunnerDeps {
  acts?: ActsForMe
  store: DataStore
  /**
   * The app's data folder. What the provider's catalogue says about pictures, and which models refused one, are kept
   * there (pictures-catalogue.json, pictures-refused.json). Left out (tests, headless): memory only.
   */
  dataDir?: string
  settings: SettingsView
  secrets: SecretsView
  providerFactory: ProviderFactory
  tools: Tool[]
  /** Shows an OS notification. The runner decides when it is wanted. */
  notify?: (title: string, body: string) => void
  /** The same, naming the card so a click on the notification can open it. */
  notifyCard?: (itemId: string, title: string, body: string) => void
  /** A chat's turn finished with a reply while the window is not in front of the person: one per chat. */
  notifyReply?: (chat: string, body: string) => void
  /** Pushes a ChatEvent to the renderer. */
  emit?: (event: ChatEvent) => void
  /** True while the app window has the person's attention. Defaults to true (no notifications in tests). */
  isFocused?: () => boolean
  now?: () => number
  /** Tests pin a zone; production uses the computer's own. */
  timeZone?: string
  /** Handing work to helpers (M10). */
  helpers?: HelperHost
  /** What each chat last ran on, so a change of engine waits for its next new chat (runtime/brains.ts). */
  locks?: BrainLocks
  /** What is on this computer, from the cached scan. */
  environment?: () => EnvironmentReport | null
  /** Runs turns through an installed AI tool on the person's own plan (Claude Code). */
  cli?: CliHost
  /** Opens a web address in the person's own browser (links the agent shows). */
  openUrl?: (url: string) => void
  /** Opens a plan sign-in page in the app's own private window, never the default browser (main/signin-window.ts). */
  openSignInWindow?: (url: string, account: string) => void
  /** The person's profiles and learned app names, for the main agent's PROFILES section. */
  profiles?: () => { profiles: AgentProfileInfo[]; learnedNames: Record<string, string> }
  /** Files the person attached: the agent may open them without asking (the session's picked files). */
  allowFiles?: (paths: string[]) => void
  devices?: RunnerDevices
  /**
   * Where the person is right now (presence/presence.ts): one note in front of each of his own messages in the main
   * thread and project chats, never in the system prompt. Left out: no note.
   */
  presence?: { note(chat: string, meta: string): Promise<string> }
  /** A small value kept on this computer only (the store's localValue). Left out: kept in memory until the app closes. */
  local?: { get(key: string): string | null; set(key: string, value: string): void }
  /** Auto-commit and push of a turn's work in a git repo (Settings > Git; git/hook.ts). */
  git?: RunGitHookLike | null
}

interface ActivityRow {
  id: string
  text: string
  /** When the call started, for how long a run took. */
  started?: number
}

const MAX_RESULT_CHARS = 160
const MAX_NOTIFICATION_CHARS = 180

/**
 * A message for the agent that is working in a chat, handed over at its next step as a message of its own (8 Dec 2026:
 * no sorting, no separate runs; the agent folds it in or hands it to a helper itself). Nothing in flight is cut off.
 */
interface Steer {
  /** Its id for the engine (a plan says by id which messages it took in). */
  id: string
  text: string
  images: string[]
  /** The person's chat row, for a typed message (helper results and card answers have none). */
  itemId?: string
  at: number
  /** His answer to a card left by a turn that only answered messages he sent on (ChatLine.copiedCards). */
  copied?: boolean
}

/**
 * One chat's line of work. Chats run in parallel: each has its own run, Stop, steer queue and transcript, and
 * the rows it writes carry its chat id.
 */
interface ChatLine {
  /** Pinned app record for this run; messages handed over mid-run do not replace it. */
  requestId?: string
  chat: string
  running: boolean
  controller: AbortController | null
  /** The lease of the turn running now. */
  leaseId: string | null
  steer: Steer[]
  /** What the person last asked this chat to do: the running task. */
  goal: string
  /** Cards this chat's run is waiting on right now. */
  waitingOn: Set<string>
  /** The approval cards among them. */
  approving: Set<string>
  /**
   * Rung when a message arrives: a plan engine's input wakes for it (Claude takes it at its next boundary; Codex, which
   * takes no input mid-turn, ends the turn at a safe moment and resumes it with the message). The API loop never
   * listens: it reads waiting messages between steps.
   */
  bell: NoteBell
  /** Entries handed to the run whose rows are not yet marked delivered. */
  taken: Steer[]
  /** The last transcript row written, so a note riding with it can be stored with it. */
  lastTurnId: string
  /** What the agent last said in this chat's running turn, for the notification when the turn ends. */
  lastSaid: string
  /** Audience of the model turn's input; background joins do not become replies to the person. */
  replyVisibility?: ChatVisibility
  /** The turn answers only messages he sent on from another chat (send-once.ts): its end is not told to the main agent. */
  copied?: boolean
  /** Cards a turn like that left waiting: the turn that goes on from his answer to one is like it too. */
  copiedCards: Set<string>
  /**
   * A main-chat turn answering another agent: its newest words (row id and text). When the turn ends they are shown
   * to him and ring once (8 Dec 2026), unless the agent already told him with message_user.
   */
  backgroundSaid?: { id: string; text: string }
  /** The agent addressed him itself this turn (message_user): its background words then stay background. */
  toldHim?: boolean
  replyTo?: string
  audienceReady?: Promise<void>
  sentToMain: string[]
  blockedTasks: Set<string>
}

/** How long the first turn after New chat waits for the summary of what came before. */
const CARRY_WAIT_MS = 20_000

export class Runner {
  private readonly acts: ActsForMe | undefined
  hasCardWaiter(id: string): boolean { return this.askWaiters.has(id) || this.decisionWaiters.has(id) }

  private readonly store: DataStore
  private readonly settings: SettingsView
  private readonly secrets: SecretsView
  private readonly providerFactory: ProviderFactory
  private readonly tools: Tool[]
  private readonly notify: (title: string, body: string) => void
  private readonly notifyCard: (itemId: string, title: string, body: string) => void
  private readonly notifyReply: (chat: string, body: string) => void
  private readonly emit: (event: ChatEvent) => void
  private readonly isFocused: () => boolean
  private readonly now: () => number
  private readonly timeZone: string | undefined
  private readonly helpers: HelperHost | undefined
  private readonly environment: () => EnvironmentReport | null
  private readonly cli: CliHost | undefined
  private readonly openUrl: (url: string) => void
  private readonly openSignInWindow: (url: string, account: string) => void
  private readonly profilesView: RunnerDeps['profiles']
  private readonly allowFiles: (paths: string[]) => void
  private readonly locks: BrainLocks | undefined
  private readonly devices: RunnerDevices | undefined
  private readonly presence: RunnerDeps['presence']
  private mainRoute: MainRoute | null = null
  /** When the message each chat is answering now was written: nothing from that moment on is 'earlier'. */
  private readonly turnRow = new Map<string, string>()
  private readonly localMarks: RunnerDeps['local']
  private readonly memoryMarks = new Map<string, string>()
  private readonly git: RunGitHookLike | null
  /** Pictures in a turn: what each model can really do, a fresh routing session to retry on, and the one turn's switch. */
  private readonly vision: VisionRouter
  /** The app is quitting: a turn cut off now keeps its lease running, so the next start resumes it. */
  private disposing = false

  private readonly lines = new Map<string, ChatLine>()
  /**
   * Every routine running now, by routine id. Routines run side by side (1 Dec 2026: one serial queue let a long
   * routine starve the others), so each run holds its own stop, card, step line and live entry; the same routine is
   * never in here twice.
   */
  private readonly routineRuns = new Map<string, RoutineRunState>()
  private readonly askWaiters = new Map<string, (answer: string | null) => void>()
  private readonly decisionWaiters = new Map<string, (approved: boolean) => void>()
  /** Card id -> the chat it is in, for every card waiting on the person. */
  private readonly waiting = new Map<string, string>()
  /** Stops following the store's card rows (dispose). */
  private readonly offCards: (() => void) | null
  private readonly activities = new Map<string, ActivityRow>()
  private readonly activityIds = new Map<number, string>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private activitySeq = 0

  constructor(deps: RunnerDeps) {
    this.acts = deps.acts
    this.store = deps.store
    this.localMarks = deps.local
    this.settings = deps.settings
    this.secrets = deps.secrets
    this.providerFactory = deps.providerFactory
    this.vision = new VisionRouter({
      stores: deps.dataDir === undefined || deps.dataDir.trim() === '' ? new MemoryVisionStores() : new FileVisionStores(deps.dataDir),
      keyFor: (id) => keyFor({ get: (name) => this.secrets.get(name) }, id),
      now: () => this.now(),
    })
    this.tools = [...deps.tools, {
      spec: {
        name: 'message_user',
        description: 'Address the person in the main conversation explicitly. Use only for a finished result they asked for, a decision they must make, or a problem that changes their plans. For a scheduled routine, pass the result to the main agent for delivery. Replies to other agents stay background. Do not repeat this text in your final reply.',
        schema: { type: 'object', properties: { text: { type: 'string', description: 'The exact user-facing message' } }, required: ['text'], additionalProperties: false },
      },
      run: async (input, ctx) => {
        if (ctx.agentLabel === 'routine' && !ctx.signal?.aborted) {
          const run = [...this.routineRuns.values()].find((run) => run.controller.signal === ctx.signal)
          if (run !== undefined) {
            const text = typeof input['text'] === 'string' ? input['text'].trim() : ''
            if (text === '') return 'No message: text is empty.'
            if (isQuietReply(text)) return 'No message: the result was QUIET.'
            if (run.relayed.has(text)) return 'Already passed to the main agent.'
            run.relayed.add(text)
            try {
              await this.deliver(text, MAIN_CHAT, { from: 'routine', name: 'Routine', chat: '', id: run.id }, 'background')
            } catch (error) {
              run.relayed.delete(text)
              throw error
            }
            return 'Passed to the main agent for delivery.'
          }
        }
        if ((ctx.chat ?? MAIN_CHAT) !== MAIN_CHAT || ctx.agentLabel !== 'main') return 'Only the main agent in the main chat can address the person here.'
        const text = typeof input['text'] === 'string' ? input['text'].trim() : ''
        if (text === '') return 'No message: text is empty.'
        await this.render({ type: 'said', text, userFacing: true }, MAIN_CHAT)
        return 'Message delivered to the person. Do not repeat it.'
      },
    }]
    this.notify = deps.notify ?? (() => undefined)
    this.notifyCard =
      deps.notifyCard ?? ((_itemId, title, body) => this.notify(title, body))
    this.notifyReply = deps.notifyReply ?? (() => undefined)
    this.emit = deps.emit ?? (() => undefined)
    this.isFocused = deps.isFocused ?? (() => true)
    this.now = deps.now ?? Date.now
    this.timeZone = deps.timeZone
    this.helpers = deps.helpers
    this.cli = deps.cli
    this.openUrl = deps.openUrl ?? (() => undefined)
    this.openSignInWindow = deps.openSignInWindow ?? (() => undefined)
    this.profilesView = deps.profiles
    this.environment = deps.environment ?? (() => null)
    this.allowFiles = deps.allowFiles ?? (() => undefined)
    this.locks = deps.locks
    this.devices = deps.devices
    this.presence = deps.presence
    this.git = deps.git ?? null
    // Every card row is a card the person can answer, whoever wrote it: this runner, a helper (runtime/helpers.ts),
    // a project agent, or a row synced from another device. Before 22 Oct 2026 only the runner's own cards were
    // tracked, so a helper's question or approval was counted on the rail ("Waiting for you", 2) but never drawn
    // in Needs you or on the phone, and a card whose helper had ended could not be answered from there at all.
    const watched = deps.store as DataStore & { onChange?: (listener: (change: CardChange) => void) => () => void }
    this.offCards =
      watched.onChange?.((change) => {
        this.trackCard(change)
        this.routineCardStopped(change)
        this.routineSwitchedOff(change)
      }) ?? null
  }

  /** Keep the waiting list in step with the store: an open card row is waiting, an answered or deleted one is not. */
  private trackCard(change: CardChange): void {
    if (change.entity !== 'chat_item') return
    if (change.reset === true) {
      void this.rearmCards().catch(() => undefined)
      return
    }
    if (change.deleted === true) {
      const id = change.id ?? (change.row as { id?: string } | undefined)?.id
      if (id !== undefined && this.waiting.delete(id)) this.emit({ type: 'chat_changed' })
      return
    }
    const row = change.row as ChatItem | undefined
    if (row === undefined || (row.kind !== 'question' && row.kind !== 'approval')) return
    if (isOpenCardRow(row)) {
      if (this.waiting.get(row.id) === chatOf(row)) return
      this.waiting.set(row.id, chatOf(row))
      this.emitFor(chatOf(row), { type: 'chat_changed' })
    } else if (this.waiting.delete(row.id)) {
      this.emitFor(chatOf(row), { type: 'chat_changed' })
    }
  }

  /** Read every card again (the store was reset, for example by a sync). */
  private async rearmCards(): Promise<void> {
    const rows = await listWhere(this.store, 'chat_item', { kinds: ['question', 'approval'] })
    const open = new Map<string, string>()
    for (const row of rows) if (isOpenCardRow(row)) open.set(row.id, chatOf(row))
    let changed = false
    for (const id of [...this.waiting.keys()]) if (!open.has(id)) changed = this.waiting.delete(id) || changed
    for (const [id, chat] of open) if (this.waiting.get(id) !== chat) {
      this.waiting.set(id, chat)
      changed = true
    }
    if (changed) this.emit({ type: 'chat_changed' })
  }

  /** What runtime/brains.ts needs to say which AI a chat thinks with. */
  /** The helper models a chat may use, by name, with what each is good for (the person's words, else a guess). */
  private async helperModels(chat: string): Promise<Array<{ name: string; goodFor: string }>> {
    const settings = this.settings.get()
    try {
      return (await rosterFor(this.brainDeps(), chat)).map((entry) => ({
        name: rosterName(settings, entry),
        goodFor: entry.goodFor.trim() || defaultGoodFor(pickModel(settings, entry)),
      }))
    } catch {
      return []
    }
  }

  private brainDeps(): BrainDeps {
    return {
      settings: this.settings,
      secrets: this.secrets,
      providerFactory: this.providerFactory,
      hasCli: this.cli !== undefined,
      store: this.store,
      ...(this.locks === undefined ? {} : { locks: this.locks }),
    }
  }

  /** What a chat thinks with, for the picker in its header. */
  chatBrain(chat: string = MAIN_CHAT): Promise<ChatBrain> {
    return chatBrainOf(this.brainDeps(), chat)
  }

  private line(chat: string = MAIN_CHAT): ChatLine {
    let line = this.lines.get(chat)
    if (line === undefined) {
      line = {
        chat,
        running: false,
        controller: null,
        leaseId: null,
        steer: [],
        goal: '',
        waitingOn: new Set(),
        copiedCards: new Set(),
        approving: new Set(),
        bell: new NoteBell(),
        taken: [],
        lastTurnId: '',
        lastSaid: '',
        sentToMain: [],
        blockedTasks: new Set(),
      }
      this.lines.set(chat, line)
    }
    return line
  }

  /** An event for a chat. The first chat's events look as they always did (no `chat` field). */
  private emitFor(chat: string, event: ChatEvent): void {
    this.emit(chat === MAIN_CHAT ? event : ({ ...event, chat } as ChatEvent))
  }

  // ---- the person's side ------------------------------------------------------------------

  /** Devices on: the main chat's one holder (devices/offload-wire.ts wrapRunner sets it). */
  setMainRoute(route: MainRoute | null): void {
    this.mainRoute = route
  }

  /** The other brain that answers this chat now, or null to answer here. Never waits long, never throws. */
  private async elsewhere(chat: string): Promise<string | null> {
    const route = this.mainRoute
    if (chat !== MAIN_CHAT || route === null || this.disposing) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([route.holder(), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MAIN_ROUTE_WAIT_MS) })])
    } catch {
      return null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Hands a card's decision or answer to the brain running its chat, when that is another one. Never throws: when
   * it cannot be sent, the card goes on here as before.
   */
  private async cardElsewhere(chat: string, op: 'decide' | 'answer', item: string, value: string, by: string): Promise<boolean> {
    const route = this.mainRoute
    if (route?.forwardCard === undefined || this.disposing) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([route.forwardCard(chat, op, item, value, by), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), CARD_FORWARD_WAIT_MS) })])
    } catch {
      return false
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * A card of a chat this brain runs, decided or answered on another device and sent here (MainRoute.forwardCard).
   * The turn waiting on it goes on; when none is waiting any more, the chat carries on from the decision here, once.
   */
  async cardFromElsewhere(op: 'decide' | 'answer', item: string, value: string, by: string): Promise<void> {
    try {
      if (op === 'decide') await this.decide(item, value === 'approve' ? 'approve' : 'decline', by, true)
      else await this.answer(item, value, by, true)
    } catch (error) {
      // Decided differently first (here, or on a third device): that decision stands.
      if (!(error instanceof CardDecidedError)) throw error
    }
  }

  /**
   * A message of his to the main chat that another of his computers stored and sent here, because this brain holds
   * the main chat now. Its row is already in the chat (written there, it replicates): the turn answers that row and
   * never writes it again. Never sent on: the brain that holds the chat answers, so two brains cannot pass it back and forth.
   */
  async runPosted(chat: string, rowId: string, text: string, attachments: Attachment[] = [], from = ''): Promise<boolean> {
    // Quitting: not taken. The sender's message stays 'sent' and its deadline hands it back to a brain that runs
    // (never dropped without a word, as it was before 8 Dec 2026).
    if (this.disposing) return false
    const clean = text.trim()
    if (clean === '') return true
    // The row normally arrives with the message; give replication a moment so the turn knows when it was sent.
    let row = await this.store.get('chat_item', rowId).catch(() => null)
    for (let wait = 0; row === null && wait < 6; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      row = await this.store.get('chat_item', rowId).catch(() => null)
    }
    if (this.disposing) return false
    const line = this.line(chat)
    const files = this.postedFiles(attachments, from)
    if (line.running) {
      // Busy: its row says it waits for the running work before the message itself is read, so a restart hands it over.
      // Taken as soon as it is in the running turn's waiting list.
      await this.patchMeta(rowId, QUEUED)
      await this.handToRun(line, rowId, clean + files.note, files.images)
      return true
    }
    const prepared = { text: clean + files.note, images: files.images }
    line.goal = clean
    // Taken once the turn's lease is stored (not when the whole turn ends, and not before: a message marked done
    // before its turn existed was lost when this brain quit in between).
    let accepted = false
    let onAccepted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      onAccepted = () => {
        accepted = true
        resolve()
      }
    })
    const run = this.begin(line, prepared.text, prepared.images, null, undefined, { id: rowId, createdAt: row?.createdAt ?? this.now(), accepted: onAccepted })
    await Promise.race([started, run.then(() => undefined, () => undefined)])
    void run.catch(() => undefined)
    return accepted
  }

  /**
   * His files on a message another brain stored: the paths are that computer's. Pictures this computer has too are
   * shown to the model; for the rest the agent is told where they are, so it fetches one with device_tool if it needs it
   * (the text the sender prepared already names each file and carries what it could read of it).
   */
  private postedFiles(attachments: Attachment[], from: string): { images: string[]; note: string } {
    const here = attachments.filter((file) => typeof file.path === 'string' && file.path !== '' && existsSync(file.path))
    if (here.length > 0) this.allowFiles(here.map((file) => file.path))
    const images = here.filter((file) => attachmentKind(file.name, file.mime) === 'image').map((file) => file.path)
    const away = attachments.filter((file) => !here.includes(file))
    if (away.length === 0) return { images, note: '' }
    const where = from === '' ? 'another of his devices' : `his device ${from}`
    return { images, note: `\n(${away.map((file) => file.name).join(', ')}: on ${where}, not on this computer. Fetch a file from there with device_tool if you need what is in it.)` }
  }

  /** Is this message of his waiting in the chat's running turn, not yet handed to it? */
  holdsWaiting(chat: string, itemId: string): boolean {
    return this.lines.get(chat)?.steer.some((entry) => entry.itemId === itemId) ?? false
  }

  /**
   * A message of his that waited too long behind a turn that never reached its next step is taken out of the waiting
   * list, because another brain answers it now (devices/offload-wire.ts). False: not waiting here (already handed over).
   */
  withdraw(chat: string, itemId: string): boolean {
    const line = this.lines.get(chat)
    if (line === undefined) return false
    const index = line.steer.findIndex((entry) => entry.itemId === itemId)
    if (index < 0) return false
    line.steer.splice(index, 1)
    return true
  }

  /**
   * Put a message in a chat. When the chat is idle it starts a run. When the chat is busy the message is stored at
   * once, marked queued and not delivered, and handed to the running agent at its next step as a message of its own
   * (or it starts the next turn, if the run ended meanwhile). The agent decides itself whether to fold it into what it
   * is doing or give it to a helper.
   */
  async send(text: string, attachments: Attachment[] = [], chat: string = MAIN_CHAT, origin?: MessageOrigin | JsonObject, via?: ChatVia, visibility?: ChatVisibility): Promise<void> {
    const clean = text.trim()
    via ??= viaFromMeta((origin ?? {}) as Record<string, unknown>) ?? undefined
    if (clean === '' && attachments.length === 0) return
    // The person handed these files over: the agent may open them without asking again.
    if (attachments.length > 0) this.allowFiles(attachments.map((attachment) => attachment.path))
    // A hand-off from his Live voice assistant (shared/sender.ts): not his words, so it is a call's hand-off (never his
    // bubble) and the agent reads what it is.
    const live = liveFromInput({ live: (origin as { live?: unknown } | undefined)?.live })
    if (live !== null && via === undefined) via = callVia(typeof (origin as { name?: unknown } | undefined)?.name === 'string' ? String((origin as { name: string }).name) : '')
    const sender = via
    const prepare = async (): Promise<PreparedMessage> => {
      const prepared = await prepareMessage(live === null ? clean : liveLabel(live) + clean, attachments)
      if (sender !== undefined) prepared.text = `${viaLabel(sender)}\n${prepared.text}`
      return prepared
    }
    // Which device it was sent from (docs/devices-protocol.md s8): the wire caller's, else this node's own.
    // Not the person's own words (a call handing over its work): the row says who, so no window draws it as his.
    const meta: JsonObject = {
      attachments: attachments as unknown as JsonObject[],
      ...chatTag(chat),
      ...this.originMeta(origin as JsonObject | undefined),
      ...(via === undefined ? { own: true } : { via: via as unknown as JsonObject }),
      ...(visibility === undefined ? {} : { visibility }),
      ...(live === null ? {} : { live: live as unknown as JsonObject }),
    }
    const line = this.line(chat)
    if (line.running) {
      // Busy: stored first, marked queued and not delivered, before anything else is awaited, so it is never lost.
      const row = await this.addUserItem(chat, clean, JSON.stringify({ ...meta, ...QUEUED }))
      const prepared = await prepare()
      // His own message carries where he is as he sends it, as at the start of a turn.
      const presence = via === undefined ? await this.presenceNote(chat, row.meta) : ''
      await this.handToRun(line, row.id, prepared.text, prepared.images, presence)
      return
    }
    const prepared = await prepare()
    // Another brain holds the main chat: his row is stored here at once (he sees it go out), that brain answers it.
    // His files go too (8 Dec 2026: a message with a file was answered here and moved the main chat to this brain).
    // Words from a helper, a routine or a call are not his: they run where they arrive and never move the main chat.
    if (via === undefined && live === null) {
      const to = await this.elsewhere(chat)
      if (to !== null && this.mainRoute !== null) {
        const row = await this.addUserItem(chat, clean, JSON.stringify({ ...meta, answeredOn: to }))
        await this.mainRoute.post(to, row.id, prepared.text, attachments)
        return
      }
    }
    if (line.running) {
      // It started working while the message was read: it joins that run like any busy message.
      const row = await this.addUserItem(chat, clean, JSON.stringify({ ...meta, ...QUEUED }))
      await this.handToRun(line, row.id, prepared.text, prepared.images, via === undefined ? await this.presenceNote(chat, row.meta) : '')
      return
    }
    await this.begin(line, prepared.text, prepared.images, { text: clean, meta: JSON.stringify(meta) })
  }

  // ---- instant send (19 Nov 2026) ----------------------------------------------------------------------------------

  private takes: PendingTakes | null = null
  /** take id -> the message row it belongs to. */
  private readonly takeRows = new Map<string, string>()

  /** The queue that writes dictated takes down (dictation/pending.ts). Without it a dictated message is sent as it is. */
  setTakes(takes: PendingTakes): void {
    this.takes = takes
  }

  /**
   * A dictated message: it is in the chat at once with its live caption, marked pending (meta.dictation), and he never
   * waits. The agent's turn waits for the whole-take text (at most the take's cap), the row is replaced in place with it,
   * and only then does the agent read it. If the pass failed or timed out the agent gets the caption plus a short note
   * and the row says so (meta.dictation.failed), which shows Retry.
   */
  async sendDictated(text: string, attachments: Attachment[], chat: string = MAIN_CHAT, origin: MessageOrigin | JsonObject | undefined, take: string, options?: { voice?: boolean; transcriptionFailed?: boolean }): Promise<void> {
    const takes = this.takes
    if (takes === null) return this.send(text, attachments, chat, origin)
    if (attachments.length > 0) this.allowFiles(attachments.map((attachment) => attachment.path))
    const caption = options?.transcriptionFailed === true || unusableTranscript(text) ? '' : text.trim()
    const meta: JsonObject = {
      attachments: attachments as unknown as JsonObject[],
      ...chatTag(chat),
      ...this.originMeta(origin as JsonObject | undefined),
      dictation: { id: take, pending: true },
      // A voice message: the chat plays his recording (voice.noteAudio of `take-<id>.wav`) and folds its text under it.
      ...(options?.voice === true && voiceFileOf(take) !== null ? { voice: { file: voiceFileOf(take) } } : {}),
      // Not with any agent yet: a restart before the take settles still hands it over (restore).
      delivered: false,
    }
    const row = await this.addUserItem(chat, caption === '' ? UNTRANSCRIBED_VOICE_NOTE : caption, JSON.stringify(meta))
    this.takeRows.set(take, row.id)
    const line = this.line(chat)
    void this.afterTake(line, row.id, take, caption, attachments)
  }

  private async afterTake(line: ChatLine, rowId: string, take: string, caption: string, attachments: Attachment[]): Promise<void> {
    const takes = this.takes
    if (takes === null) return
    const settled = await takes.settled(take, Infinity, caption)
    const clean = settled?.clean === true
    const fallback = unusableTranscript(caption) || unusableTranscript(settled?.text ?? caption)
      ? UNTRANSCRIBED_VOICE_NOTE
      : (settled?.text ?? caption)
    const said = clean ? settled.text : fallback
    if (this.disposing) return
    const audio = await takes.audioAttachment(take)
    if (audio === null) return
    const files = [...attachments.filter((file) => file.path !== audio.path), audio]
    this.allowFiles([audio.path])
    await this.refineDictated(take, said, clean, line.chat, files)
    if (this.disposing) return
    const note = clean ? 'transcript from full audio' : said === UNTRANSCRIBED_VOICE_NOTE ? null : settled?.note
    const prepared = await prepareMessage(note ? `${said}\n(${note})` : said, files)
    if (line.running) await this.patchMeta(rowId, QUEUED)
    // Keep this turn on the computer with the immutable source recording.
    if (!line.running) line.goal = said
    await this.handToRun(line, rowId, prepared.text, prepared.images)
  }

  /** The row of a dictated message becomes `text`, in place; `clean` false marks the take failed (Retry). */
  async refineDictated(take: string, text: string, clean: boolean, chat: string | null = null, attachments?: Attachment[]): Promise<void> {
    const rowId = this.takeRows.get(take) ?? (await this.rowOfTake(take, chat ?? MAIN_CHAT))
    if (rowId === null) return
    const row = await this.store.get('chat_item', rowId)
    if (row === null) return
    const meta = parseMeta(row.meta)
    meta['dictation'] = { id: take, pending: false, ...(clean ? { final: true } : { failed: true }) }
    if (attachments !== undefined) meta['attachments'] = attachments as unknown as JsonObject[]
    await this.store.upsert('chat_item', { id: row.id, kind: row.kind, text: text === '' ? row.text : text, meta: JSON.stringify(meta) })
    this.emitFor(chatOf(row), { type: 'chat_changed' })
  }

  /** A Retry started: the row of a dictated message shows Refining again; its words stay as they are until the pass answers. */
  async markRefining(take: string, chat: string | null = null): Promise<void> {
    const rowId = this.takeRows.get(take) ?? (await this.rowOfTake(take, chat ?? MAIN_CHAT))
    if (rowId === null) return
    const row = await this.store.get('chat_item', rowId)
    if (row === null) return
    const meta = parseMeta(row.meta)
    meta['dictation'] = { id: take, pending: true }
    await this.store.upsert('chat_item', { id: row.id, kind: row.kind, text: row.text, meta: JSON.stringify(meta) })
    this.emitFor(chatOf(row), { type: 'chat_changed' })
  }

  private async rowOfTake(take: string, chat: string): Promise<string | null> {
    // After a restart the map is empty: look at that chat's latest messages of his, by index.
    const rows = this.store.listWhere === undefined ? [] : await this.store.listWhere('chat_item', { chat, kind: 'user', limit: 60 })
    for (const row of rows) {
      const dictation = parseMeta(row.meta)['dictation'] as { id?: unknown } | undefined
      if (dictation?.id === take) return row.id
    }
    return null
  }

  /** The presence note for one of his messages (already stored), or '' when there is none. */
  private async presenceNote(chat: string, meta: string): Promise<string> {
    const presence = this.presence
    if (presence === undefined) return ''
    try {
      return await presence.note(chat, meta)
    } catch {
      return ''
    }
  }

  /**
   * A message from another chat: the main agent starting or steering a project chat, or a project chat writing to
   * the main thread (tools/projects.ts). It shows in `chat` labelled with who sent it and runs that chat's turn like
   * a message from the person; while the chat is busy it joins the running work. Never waits for the turn.
   */
  async receive(chat: string, text: string, via: ChatVia, visibility?: ChatVisibility): Promise<void> {
    const clean = text.trim()
    if (clean === '') return
    const line = this.line(chat)
    const projectForward = sendScope.getStore()?.rowId.startsWith('project-end-') === true
    // Background or not rides in the meta the row already keeps its sender in; on a foreground row the key is simply
    // absent, so an older node reads exactly the row it always did. The model's context is this text, whole, either way.
    const where = visibility ?? viaVisibility(via)
    const meta = JSON.stringify({ ...chatTag(chat), via: via as unknown as JsonObject, ...(where === 'background' ? { visibility: 'background' } : {}), ...(projectForward ? { delivered: false } : {}) })
    const said = `${viaLabel(via)} ${clean}`
    // Another brain holds the main chat: a helper's result, a desk's or a routine's notice goes there too, so one main
    // agent answers him and its voice notes stream from there (9 Dec 2026: helpers this PC had started woke the PC's own
    // main agent, and its voice notes reached his phone only once whole). It never moves the main chat: not his words.
    if (!line.running && !projectForward) {
      const to = await this.elsewhere(chat)
      if (to !== null && this.mainRoute !== null && !line.running) {
        const row = await this.addUserItem(chat, clean, JSON.stringify({ ...JSON.parse(meta), answeredOn: to }))
        await this.mainRoute.post(to, row.id, said, [])
        return
      }
    }
    if (!line.running) {
      void this.begin(line, said, [], { text: clean, meta })
      return
    }
    const row = await this.addUserItem(chat, clean, JSON.stringify({ ...JSON.parse(meta), ...QUEUED }))
    await this.handToRun(line, row.id, said, [])
  }

  /**
   * A message for a chat that is working: the running agent gets it at its next step as a message of its own (the API
   * loop between steps, after the results of the step in flight; a plan through the engine's own input). Nothing in
   * flight is cut off for it. If the run ended meanwhile, it starts the next turn. Its row already says delivered:
   * false, so a restart before the agent has it hands it over then (restore); it says delivered once the agent has it.
   */
  private async handToRun(line: ChatLine, itemId: string, text: string, images: string[], presence = ''): Promise<void> {
    const lead = presence === '' ? '' : `${presence}\n`
    if (!line.running) {
      await this.patchMeta(itemId, { delivered: true })
      const row = await this.store.get('chat_item', itemId).catch(() => null)
      await this.begin(line, lead + text, images, null, undefined, { id: itemId, createdAt: row?.createdAt ?? this.now() })
      return
    }
    const pictures = images.length > 0 ? `\n(Pictures attached: ${images.join(', ')}. Look at them with your file tools.)` : ''
    this.pushSteer(line, { id: itemId, text: lead + text + pictures, images, itemId, at: this.now() })
    this.emitFor(line.chat, { type: 'chat_changed' })
  }

  /** A message for the running work. Never twice: one already waiting or already handed over is not added again. */
  private pushSteer(line: ChatLine, entry: Steer): void {
    if (entry.itemId !== undefined && (line.steer.some((each) => each.itemId === entry.itemId) || line.taken.some((each) => each.itemId === entry.itemId))) return
    line.steer.push(entry)
    line.bell.ring()
  }

  /** Hand every waiting message to the API loop (once). Their rows are marked delivered by `delivered`. */
  private takeSteer(line: ChatLine): string[] {
    const entries = line.steer.splice(0)
    line.taken.push(...entries)
    return entries.map((entry) => entry.text)
  }

  /**
   * How a plan engine gets the messages sent while it works: each as a message of its own, never inside a tool result
   * (careful agents rightly ignore text there as prompt injection). Delivered once the engine says it took it in; one it
   * never got to goes back in line, in order, for the next turn.
   */
  private turnMessages(line: ChatLine, budget: StepBudget | null = null): TurnMessages {
    return {
      take: () => {
        const entries = line.steer.splice(0)
        line.taken.push(...entries)
        return entries.map((entry) => ({ id: entry.id, text: entry.text }))
      },
      waiting: () => line.steer.length > 0,
      // A step already chosen is never held back for a message: it runs, and the message comes right after it.
      hold: () => false,
      read: async (ids) => {
        const read = line.taken.filter((entry) => ids.includes(entry.id))
        line.taken = line.taken.filter((entry) => !ids.includes(entry.id))
        // A message read mid-turn starts a new turn's count: the cap is per message, not per engine run.
        if (read.length > 0) budget?.reset()
        // ...and it is the request what follows answers: his sends from here on belong to it.
        const newest = read[read.length - 1]
        if (newest !== undefined) void requestFromMessage(this.store, newest.id).then((request) => { if (request !== null) line.requestId = request.id }).catch(() => undefined)
        line.audienceReady = this.adoptAudience(line, read)
        await this.markDelivered(read)
      },
      putBack: (ids) => {
        const back = line.taken.filter((entry) => ids.includes(entry.id))
        line.taken = line.taken.filter((entry) => !ids.includes(entry.id))
        line.steer.unshift(...back)
      },
      bell: line.bell,
    }
  }

  /** The notes handed over are in the run's transcript now: their rows say delivered, so a restart never resends them. */
  private async delivered(line: ChatLine): Promise<void> {
    const entries = line.taken.splice(0)
    await this.adoptAudience(line, entries)
    await this.markDelivered(entries)
  }

  /**
   * "Stopped" only when he stopped it (7 Dec 2026). A turn a newer message overtook is superseded: the notice said
   * nothing he asked for and left two bare "Stopped" labels where an answer belonged.
   */
  private async stoppedNotice(line: ChatLine): Promise<void> {
    const origin = line.replyTo === undefined ? null : await this.store.get('chat_item', line.replyTo).catch(() => null)
    if (origin !== null) {
      const [newest] = await listWhere(this.store, 'chat_item', { chat: line.chat, kind: 'user', newestFirst: true, limit: 1 }).catch(() => [])
      if (newest !== undefined && newest.createdAt > origin.createdAt) return
    }
    await this.notice('Stopped', line.chat)
  }

  private async adoptAudience(line: ChatLine, entries: Steer[]): Promise<void> {
    // Anything else that joins the turn (the main agent's task, a card answer, his typed words) makes it one it is told of.
    if (!onlyCopies(entries)) line.copied = false
    if (line.chat !== MAIN_CHAT) return
    const rows = await Promise.all(entries.filter((entry) => entry.itemId !== undefined).map((entry) => this.store.get('chat_item', entry.itemId!)))
    const own = rows.find((row) => row !== null && rowVisibility(row) === 'foreground')
    const origin = own ?? [...rows].reverse().find((row) => row !== null)
    if (origin !== null && origin !== undefined) {
      line.replyVisibility = rowVisibility(origin)
      line.replyTo = origin.id
    }
  }

  private async markDelivered(entries: Steer[]): Promise<void> {
    for (const entry of entries) {
      if (entry.itemId === undefined) continue
      try {
        const row = await this.store.get('chat_item', entry.itemId)
        if (row !== null && parseMeta(row.meta)['delivered'] === false) await this.patchMeta(entry.itemId, { delivered: true })
      } catch {
        // The row is gone: nothing to mark.
      }
    }
  }

  /** Stop a chat's turn in flight. Messages already sent to it are not lost: they start the next turn. */
  stop(chat: string = MAIN_CHAT): void {
    const controller = this.line(chat).controller
    if (controller !== null) controller.abort()
  }

  /** One chat's run and cards. With no chat: whether any chat is running, and every waiting card. */
  state(chat?: string): RunState {
    if (chat === undefined) {
      return { running: [...this.lines.values()].some((line) => line.running), waiting: [...this.waiting.keys()] }
    }
    return {
      running: this.lines.get(chat)?.running ?? false,
      waiting: [...this.waiting.entries()].filter(([, owner]) => owner === chat).map(([id]) => id),
    }
  }

  /**
   * Every chat with something going on: running or waiting on the person. `alongside` stays on the wire for older
   * devices and is always 0: nothing runs alongside a chat any more (8 Dec 2026), and its helpers work out of sight.
   */
  states(): ChatRunInfo[] {
    const chats = new Set<string>([...this.lines.keys(), ...this.waiting.values()])
    const out: ChatRunInfo[] = []
    for (const chat of chats) {
      const running = this.lines.get(chat)?.running ?? false
      const waiting = [...this.waiting.entries()].filter(([, owner]) => owner === chat).map(([id]) => id)
      if (running || waiting.length > 0) out.push({ chat, running, waiting, alongside: 0 })
    }
    return out
  }

  /**
   * A new project chat with this message's chat history up to and including it. Returns the new chat id. Never from
   * the main chat (8 Dec 2026): that is one ongoing conversation with his main agent; New chat starts it fresh.
   */
  async branch(itemId: string): Promise<string> {
    const point = await this.store.get('chat_item', itemId)
    if (point === null) throw new Error('That message is gone.')
    if (chatOf(point) === MAIN_CHAT) throw new Error('The main chat cannot be branched. Use New chat to start it fresh.')
    const result = await branchChat(this.store, itemId, this.now)
    if (result === null) throw new Error('That message is gone.')
    // A branch of a project chat is a chat in the same project.
    const from = chatOf(point)
    const project = from === MAIN_CHAT ? undefined : (await this.store.list('project')).find((each) => each.chats.includes(from))
    if (project !== undefined) await this.store.upsert('project', { id: project.id, chats: [...project.chats, result.chat] })
    this.emitFor(result.chat, { type: 'chat_changed' })
    return result.chat
  }

  /**
   * An internal result retains a sender row and enters the model as a labelled user turn.
   * While the chat is running it joins at the next boundary and can be recovered after a restart.
   */
  async deliver(text: string, chat: string = MAIN_CHAT, via?: ChatVia, visibility?: ChatVisibility): Promise<void> {
    const clean = text.trim()
    if (clean === '') return
    // Completion notes are not his directives and never borrow the last turn's authorization (request-carried approvals).
    const line = this.line(chat)
    if (!line.running) line.requestId = ''
    const from = via ?? legacyVia(clean) ?? { from: 'system', name: 'Agent update', chat: '' }
    // Background or foreground is decided by WHO sent it, here, where the row is written: a project chat's turn, a
    // helper's result, a routine or a desk is background; anything else is his conversation. Never by the text.
    await this.receive(chat, clean, from, visibility ?? viaVisibility(from))
  }

  /** Answer a question card, now or after a restart. */
  async answer(itemId: string, answer: string, by = THIS_DEVICE, forwarded = false): Promise<void> {
    const row = await this.store.get('chat_item', itemId)
    // A press on a card that is gone must say so, never look dead (11 Dec 2026): the window and the phone show the
    // message on the card, where he pressed.
    if (row === null || row.kind !== 'question') throw new CardGoneError()
    const meta = parseMeta(row.meta)
    if (typeof meta['helper'] === 'string' && this.helpers?.answer !== undefined) {
      if (await this.helpers.answer(itemId, answer, by)) return
    }
    const chat = chatOf(row)
    // The first answer is claimed in one step on the row (runtime/card-claim.ts): only the request that wins
    // resumes the waiter or starts the continuation. A later one is told what the card already says.
    const claim = await claimCard(this.store, itemId, 'answer', answer, by, this.now())
    if (claim === null) throw new CardClosedError(closedWhyOf(row))
    const waiter = this.askWaiters.get(itemId)
    if (!claim.won) {
      // The card was answered where the waiter is not (another brain, replicated): the waiter proceeds with what the
      // card shows. Only the winner ever starts a continuation, or this brain when the winner sent it here to.
      if (claim.entry.value !== answer) {
        if (waiter !== undefined) waiter(claim.entry.value)
        throw new CardDecidedError('answer', claim.entry)
      }
      if (!forwarded && (claim.entry.by !== by || this.now() - claim.entry.at > CARD_REPEAT_QUIET_MS)) throw new CardDecidedError('answer', claim.entry)
      if (waiter !== undefined) waiter(claim.entry.value)
      else if (forwarded) {
        this.waiting.delete(itemId)
        this.emitFor(chat, { type: 'chat_changed' })
        await this.continueAfterCard(`The user answered your question "${row.text}" with: ${answer}`, chat, itemId)
      }
      return
    }
    this.waiting.delete(itemId)
    this.emitFor(chat, { type: 'chat_changed' })

    if (waiter !== undefined) {
      waiter(answer)
      return
    }
    // Its chat runs on another brain: the turn there goes on, never a second one here.
    if (!forwarded && (await this.cardElsewhere(chat, 'answer', itemId, answer, by))) return
    await this.continueAfterCard(`The user answered your question "${row.text}" with: ${answer}`, chat, itemId)
  }

  /**
   * The person chose Run without asking for this computer: every card still waiting on a command, code or a
   * file (the main agent's or a helper's) goes ahead too. Cards for anything sent or done elsewhere stay.
   */
  async approveComputerCards(): Promise<number> {
    const rows = await listWhere(this.store, 'chat_item', { kind: 'approval' })
    let count = 0
    for (const row of rows) {
      if (row.kind !== 'approval') continue
      const meta = parseMeta(row.meta)
      if (meta['scope'] !== 'computer' || (typeof meta['decision'] === 'string' && meta['decision'] !== '')) continue
      try {
        await this.decide(row.id, 'approve')
        count += 1
      } catch (error) {
        // Someone decided it, or it closed, between the list and now: that stands, and the rest still go ahead.
        if (!(error instanceof CardDecidedError) && !(error instanceof CardClosedError) && !(error instanceof CardGoneError)) throw error
      }
    }
    return count
  }

  /**
   * Approve or decline an approval card, now or after a restart. The first decision wins (runtime/card-claim.ts,
   * review finding R1): it is claimed in one step on the row, and only that request resumes the waiter or starts a
   * continuation. The same decision again is quiet; a different one throws "already decided: <decision> by <device>",
   * which the window and the phone show. `by`: the device the request came from.
   */
  async decide(itemId: string, decision: Decision, by = THIS_DEVICE, forwarded = false): Promise<void> {
    const row = await this.store.get('chat_item', itemId)
    // A press on a card that is gone must say so, never look dead (11 Dec 2026).
    if (row === null || row.kind !== 'approval') throw new CardGoneError()
    const meta = parseMeta(row.meta)
    if (typeof meta['helper'] === 'string' && this.helpers?.decide !== undefined) {
      if (await this.helpers.decide(itemId, decision, by)) return
    }
    const summary = typeof meta['summary'] === 'string' ? meta['summary'] : row.text
    const chat = chatOf(row)

    const claim = await claimCard(this.store, itemId, 'decision', decision, by, this.now())
    if (claim === null) throw new CardClosedError(closedWhyOf(row))
    const waiter = this.decisionWaiters.get(itemId)
    if (!claim.won) {
      // Decided where the waiter is not (another brain, replicated): the waiter proceeds with what the card shows,
      // never with this request. Only the winner ever starts a continuation, or this brain when the winner sent it here.
      if (waiter !== undefined) waiter(claim.entry.value === 'approve')
      if (claim.entry.value !== decision) throw new CardDecidedError('decision', claim.entry)
      // The same decision, pressed again: a double tap or a retry of his own press stays quiet, but one already
      // decided on this card by another device (or long ago) says so instead of nothing happening (11 Dec 2026).
      if (!forwarded && (claim.entry.by !== by || this.now() - claim.entry.at > CARD_REPEAT_QUIET_MS)) throw new CardDecidedError('decision', claim.entry)
      if (waiter === undefined && forwarded) {
        this.waiting.delete(itemId)
        this.emitFor(chat, { type: 'chat_changed' })
        await this.continueAfterCard(`The user ${decision === 'approve' ? 'approved' : 'declined'} your request: ${summary}`, chat, itemId)
      }
      return
    }
    this.waiting.delete(itemId)
    this.emitFor(chat, { type: 'chat_changed' })

    if (waiter !== undefined) {
      waiter(decision === 'approve')
      return
    }
    // Its chat runs on another brain: the turn there goes on, never a second one here.
    if (!forwarded && (await this.cardElsewhere(chat, 'decide', itemId, decision, by))) return
    const verb = decision === 'approve' ? 'approved' : 'declined'
    await this.continueAfterCard(`The user ${verb} your request: ${summary}`, chat, itemId)
  }

  /**
   * Dismiss one or more approval or question cards so the dismissal syncs across every linked device.
   * Never approves anything: an undecided card is closed with `closedReason = 'dismissed'` and any active waiter
   * resolves as declined/null. An already-decided card keeps its recorded decision and adds `dismissedAt`.
   */
  async dismiss(itemIds: string[], by = THIS_DEVICE): Promise<number> {
    const now = this.now()
    let count = 0
    const touchedChats = new Set<string>()
    for (const itemId of itemIds) {
      const row = await this.store.get('chat_item', itemId)
      if (row === null || (row.kind !== 'approval' && row.kind !== 'question')) continue
      const meta = parseMeta(row.meta)
      const decided =
        (row.kind === 'approval' && typeof meta['decision'] === 'string' && meta['decision'] !== '') ||
        (row.kind === 'question' && typeof meta['answer'] === 'string' && meta['answer'] !== '')
      const closed = typeof meta['closedAt'] === 'number' && meta['closedAt'] > 0
      const nextMeta: Record<string, unknown> = { ...meta, dismissedAt: now, dismissedBy: by }
      if (!decided && !closed) {
        nextMeta['closedAt'] = now
        nextMeta['closedReason'] = 'dismissed'
        nextMeta['closedWhy'] = `Dismissed by ${by}`
      }
      await this.store.upsert('chat_item', { id: row.id, kind: row.kind, text: row.text, meta: JSON.stringify(nextMeta) })
      this.waiting.delete(itemId)
      const decWaiter = this.decisionWaiters.get(itemId)
      if (decWaiter !== undefined) {
        this.decisionWaiters.delete(itemId)
        decWaiter(false)
      }
      const askWaiter = this.askWaiters.get(itemId)
      if (askWaiter !== undefined) {
        this.askWaiters.delete(itemId)
        askWaiter(null)
      }
      touchedChats.add(chatOf(row))
      count += 1
    }
    for (const chat of touchedChats) this.emitFor(chat, { type: 'chat_changed' })
    return count
  }

  /**
   * A tap on a button the agent drew (OpenUI). It goes to the agent quietly: no bubble from the person, the model
   * is told it was a button tap, and the message remembers the tap so the button keeps saying Sent. As on the
   * phone (AgentRuntime.sendQuiet). While a run is active it is handed to that run at its next step.
   */
  async tap(itemId: string, label: string, message: string, tapId = ''): Promise<void> {
    const clean = message.trim()
    if (clean === '') return
    const row = await this.store.get('chat_item', itemId)
    if (row === null || row.kind !== 'agent') return
    const chat = chatOf(row)
    // Record, then dispatch, and the record is the check (review finding F2): in one step on the row, so a retry
    // of the same tap (`tapId` from the client: the window, the phone, a mini-app) never reaches the model twice,
    // even after a restart. A deliberate second tap carries a new id. An old client sends none: the same words on
    // the same message within a few seconds count as one tap (runtime/card-claim.ts).
    const fresh = await claimTap(this.store, itemId, clean, tapId.trim().slice(0, 100), this.now())
    if (fresh === null || !fresh) return
    this.emitFor(chat, { type: 'chat_changed' })
    const note = quietTapNote(label, clean)
    const line = this.line(chat)
    if (line.running) {
      this.pushSteer(line, { id: randomUUID(), text: note, images: [], at: this.now() })
      return
    }
    await this.begin(line, note, [], null)
  }

  /**
   * Startup repair. An activity left running by a crash becomes an error, and cards nobody answered
   * are re-armed so answering one still carries the conversation on.
   */
  async restore(): Promise<void> {
    // Helpers the app closed under are ended and their creators told, once this repair is done (a notice starts a
    // turn, whose rows must not be caught by the repair below).
    await this.helpers?.restore?.({ defer: true })
    try {
      await this.repairRows()
    } finally {
      this.helpers?.flushNotices?.()
    }
  }

  private async repairRows(): Promise<void> {
    // Steps left running, by a raw match inside the database, and every row that is not a step: never the 57,000
    // finished steps (nearly all of the table's 240 MB) parsed on every start (28 Oct 2026).
    // A step can only have been left running by a run since the app's previous start: only those steps are looked
    // at (the raw match over all 57,000 took most of a second on the main thread). No previous start recorded
    // (first start of this build): all of them, once. The last two hours' are read whole too, as a safety net.
    const local = this.store as DataStore & { localValue?(key: string): string | null; setLocalValue?(key: string, value: string): void }
    const previous = Number(local.localValue?.(LAST_START_KEY) ?? '')
    local.setLocalValue?.(LAST_START_KEY, String(this.now()))
    const since = Number.isFinite(previous) && previous > 0 ? Math.max(0, previous - RECENT_STEPS_MS) : 0
    const [running, recent, rest] = await Promise.all([
      listWhere(this.store, 'chat_item', { kind: 'activity', contains: RUNNING_IN_META, ...(since > 0 ? { since } : {}) }),
      listWhere(this.store, 'chat_item', { kind: 'activity', since: this.now() - RECENT_STEPS_MS }),
      // The cards (to re-arm the open ones) and messages no agent has had yet, nothing else.
      listWhere(this.store, 'chat_item', { kinds: ['question', 'approval'] }),
    ])
    const [waitingRows, legacyRows] = await Promise.all([
      listWhere(this.store, 'chat_item', { kind: 'user', contains: UNDELIVERED_IN_META, ...(since > 0 ? { since } : {}) }),
      listWhere(this.store, 'chat_item', { kind: 'user', contains: PENDING_ROUTE_IN_META, ...(since > 0 ? { since } : {}) }),
    ])
    const items = [...new Map([...running, ...recent, ...rest, ...waitingRows, ...legacyRows].map((row) => [row.id, row])).values()]
    const undelivered = new Map<string, ChatItem[]>()
    let changed = false

    for (const item of items) {
      const meta = parseMeta(item.meta)

      if (item.kind === 'activity' && meta['status'] === 'running') {
        await this.store.upsert('chat_item', {
          id: item.id,
          kind: item.kind,
          text: item.text,
          meta: JSON.stringify({ ...meta, status: 'error', summary: 'Interrupted' }),
        })
        changed = true
      }

      if (isOpenCardRow(item)) this.waiting.set(item.id, chatOf(item))

      // A message no agent had when the app closed (sent while it was busy, or an older build's busy message still
      // being sorted): it is delivered now, once. One already in the transcript is only marked. One another brain
      // answers (answeredOn) is that brain's.
      if (item.kind === 'user' && (meta['delivered'] === false || meta['route'] === 'pending') && meta['answeredOn'] === undefined) {
        const chat = chatOf(item)
        if (await this.inTranscript(chat, item)) {
          await this.patchMeta(item.id, { delivered: true })
        } else {
          await this.patchMeta(item.id, { delivered: false })
          const list = undelivered.get(chat) ?? []
          list.push(item)
          undelivered.set(chat, list)
        }
        changed = true
      }
    }

    if (changed) this.emit({ type: 'chat_changed' })
    for (const [chat, rows] of undelivered) {
      const typed: ChatItem[] = []
      for (const row of rows) {
        const meta = parseMeta(row.meta)
        const dictation = meta['dictation'] as { id?: unknown } | undefined
        if (typeof dictation?.id !== 'string' || this.takes === null) {
          typed.push(row)
          continue
        }
        this.takeRows.set(dictation.id, row.id)
        const attachments = Array.isArray(meta['attachments']) ? meta['attachments'] as unknown as Attachment[] : []
        void this.afterTake(this.line(chat), row.id, dictation.id, row.text, attachments)
      }
      if (typed.length > 0) this.redeliver(chat, typed)
    }
  }

  /** Is this message of his already in its chat's transcript (handed over before the app closed)? */
  private async inTranscript(chat: string, item: ChatItem): Promise<boolean> {
    const words = item.text.trim()
    if (words === '') return false
    const needle = JSON.stringify(words).slice(1, -1)
    const turns = await listWhere(this.store, 'turn', { thread: threadFor(chat), since: Math.max(0, item.createdAt - 1) })
    return turns.some((turn) => turn.thread === threadFor(chat) && turn.createdAt >= item.createdAt - 1 && (turn.json.includes(needle) || turn.json.includes(words)))
  }

  /** Messages no agent had before a restart, in the order they were sent: into the running work, or a turn of their own. */
  private redeliver(chat: string, rows: ChatItem[]): void {
    const line = this.line(chat)
    const sorted = [...rows].sort((a, b) => a.createdAt - b.createdAt)
    const entries: Steer[] = sorted.map((row) => ({
      id: row.id,
      text: senderOfRow(row) === null ? row.text : `${viaLabel(senderOfRow(row)!)}\n${row.text}`,
      images: [],
      itemId: row.id,
      at: this.now(),
    }))
    if (line.running) {
      for (const entry of entries) this.pushSteer(line, entry)
      return
    }
    const last = sorted[sorted.length - 1]
    void this.markDelivered(entries)
    void this.begin(line, entries.map((entry) => entry.text).join('\n\n'), [], null, undefined, last === undefined ? undefined : { id: last.id, createdAt: last.createdAt }, onlyCopies(entries))
  }

  dispose(): void {
    this.disposing = true
    this.offCards?.()
    for (const line of this.lines.values()) line.controller?.abort()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    for (const run of this.routineRuns.values()) run.controller.abort()
  }

  // ---- routines ---------------------------------------------------------------------------

  /**
   * Run one routine in the background. It is a separate run from the main conversation: it does not
   * queue, steer or block what the person types, and it leaves no turn rows behind. If it needs the
   * person, it posts a question or approval card and ends with "Waiting for you".
   */
  async runRoutine(source: TriggerRow, slot?: { key: string; fence: number }): Promise<RoutineRunResult> {
    // The slot's key goes into the run: whatever it does outside (a message, a post, a mail) can dedupe on it, so a slot
    // that two brains both ran (a cut link) does its side effects once.
    const trigger: TriggerRow = slot === undefined ? source : { ...source, prompt: `${source.prompt}\n\n[Run key ${slot.key}. If a tool or service you call takes an idempotency key or can be checked for an earlier result, use this key, and do not repeat anything already done for it.]` }
    // The same routine is never in two runs at once (the scheduler and this both keep that rule).
    if (this.routineRuns.has(trigger.id)) return { text: 'That routine is already running.', waiting: false }
    // The run's own stop, made before anything starts: the card's X, helper_stop, Stop all and switching the routine
    // off all end it through here, the engine's process included (28 Oct 2026: none of them could).
    const controller = new AbortController()
    const run: RoutineRunState = {
      id: trigger.id,
      cardId: routineCardId(trigger.id),
      controller,
      stopBy: null,
      waiting: false,
      relayed: new Set(),
      live: null,
      card: null,
    }
    this.routineRuns.set(trigger.id, run)
    const live = liveRuns.start({
      id: run.cardId,
      kind: 'routine',
      label: trigger.name,
      owner: 'routine',
      startedAt: this.now(),
      stop: (by) => {
        if (run.stopBy === null) run.stopBy = by === '' ? 'it was stopped' : `stopped by ${by}`
        controller.abort()
      },
    })
    run.live = live
    let outcome: RoutineRunResult = { text: 'The routine stopped.', waiting: false, failed: true }
    await this.openRoutineCard(run, trigger).catch(() => undefined)
    try {
      // Only a stop from outside (its X, helper_stop, switched off) makes it stopped; a routine that ends itself on a
      // card aborts its own turn and is waiting, not stopped.
      outcome = run.stopBy !== null ? { text: 'Stopped before it started.', waiting: false, failed: true, stopped: true } : await this.runRoutineTurn(run, trigger)
      if (run.stopBy !== null) outcome = { text: stoppedText(run.stopBy), waiting: false, failed: true, stopped: true }
      return outcome
    } catch (error) {
      outcome = run.stopBy !== null
        ? { text: stoppedText(run.stopBy), waiting: false, failed: true, stopped: true }
        : { text: friendlyError(error), waiting: false, failed: true }
      throw error
    } finally {
      await this.closeRoutineCard(run, outcome).catch(() => undefined)
      live.end()
      this.routineRuns.delete(trigger.id)
      // The routine's run is over: the tabs it opened close now (browser/run-tabs.ts), once no routine is using them.
      if (this.routineRuns.size === 0) runEnded('routine')
    }
  }

  /** The routine's card goes up in the main chat as working, so the sidebar shows it running. */
  private async openRoutineCard(run: RoutineRunState, trigger: TriggerRow): Promise<void> {
    const id = run.cardId
    const existing = await this.store.get('chat_item', id)
    const old = existing === null ? {} : parseMeta(existing.meta)
    const startedAt = this.now()
    run.card = { stepAt: 0, step: '', timer: null }
    await this.store.upsert('chat_item', {
      id,
      kind: 'helper',
      text: trigger.prompt.slice(0, 2000),
      meta: JSON.stringify({
        ...old,
        id,
        label: trigger.name,
        state: 'working',
        summary: 'Starting',
        queued: false,
        startedAt,
        endedAt: null,
        result: '',
        routine: { id: trigger.id, name: trigger.name },
      }),
    })
    this.emitFor(MAIN_CHAT, { type: 'chat_changed' })
  }

  /** The step a routine is on, as its card's line: written at most every ROUTINE_STEP_MS, the newest one last. */
  private routineStep(run: RoutineRunState, text: string): void {
    const card = run.card
    const step = clip(text.replace(/\s+/g, ' ').trim(), 140)
    if (card === null || step === '') return
    card.step = step
    run.live?.step(step)
    if (card.timer !== null) return
    const wait = Math.max(0, card.stepAt + ROUTINE_STEP_MS - this.now())
    card.timer = setTimeout(() => {
      card.timer = null
      if (this.routineRuns.get(run.id) !== run) return
      card.stepAt = this.now()
      void this.keepRoutineCard(run, card.step).catch(() => undefined)
    }, wait)
    card.timer.unref?.()
  }

  private async closeRoutineCard(run: RoutineRunState, outcome: RoutineRunResult): Promise<void> {
    const card = run.card
    run.card = null
    if (card === null) return
    if (card.timer !== null) clearTimeout(card.timer)
    const result = outcome.waiting ? WAITING_FOR_USER : outcome.text.trim()
    await this.patchRoutineCard(run.cardId, {
      state: outcome.stopped === true ? 'stopped' : outcome.failed === true ? 'failed' : 'done',
      summary: clip((result.split('\n').find((line) => line.trim() !== '') ?? 'Done').trim(), 140),
      result: result.slice(0, 6000),
      endedAt: this.now(),
    }, false)
  }

  private async patchRoutineCard(id: string, patch: Record<string, unknown>, onlyWhileWorking: boolean): Promise<void> {
    const row = await this.store.get('chat_item', id)
    if (row === null) return
    const meta = parseMeta(row.meta)
    if (onlyWhileWorking && meta['state'] !== 'working') return
    await this.store.upsert('chat_item', { id, kind: row.kind, text: row.text, meta: JSON.stringify({ ...meta, ...patch }) })
    this.emitFor(MAIN_CHAT, { type: 'chat_changed' })
  }

  /**
   * The running routine's card says working, with its step, for as long as it runs: anything that marked it ended
   * while it still ran (the start-up repair did, 28 Oct 2026, and the run went on unseen) is put right. A card
   * marked stopped stops the run instead.
   */
  private async keepRoutineCard(run: RoutineRunState, step: string): Promise<void> {
    const id = run.cardId
    const row = await this.store.get('chat_item', id)
    if (row === null || this.routineRuns.get(run.id) !== run) return
    const meta = parseMeta(row.meta)
    if (meta['state'] === 'stopped') {
      liveRuns.stop(id, 'the person, from its card')
      return
    }
    await this.store.upsert('chat_item', { id, kind: row.kind, text: row.text, meta: JSON.stringify({ ...meta, state: 'working', summary: step, endedAt: null, result: '', endReason: undefined }) })
    this.emitFor(MAIN_CHAT, { type: 'chat_changed' })
  }

  /** A routine switched off or deleted while it runs: its run stops (the others carry on). */
  private routineSwitchedOff(change: CardChange): void {
    if ((change.entity as string) !== 'trigger') return
    const row = change.row as { id?: unknown; enabled?: unknown } | undefined
    const gone = change.deleted === true ? change.id : undefined
    const off = row !== undefined && row.enabled === false ? row.id : undefined
    for (const run of [...this.routineRuns.values()]) {
      if (gone === run.id) liveRuns.stop(run.cardId, 'deleting the routine')
      else if (off === run.id) liveRuns.stop(run.cardId, 'switching the routine off')
    }
  }

  /** Stop on a routine's card (the helpers view, a phone): the helper service marks it stopped, and that run ends. */
  private routineCardStopped(change: CardChange): void {
    const row = change.row as { id?: unknown; meta?: unknown } | undefined
    if (row === undefined || typeof row.id !== 'string' || typeof row.meta !== 'string') return
    if (parseMeta(row.meta)['state'] !== 'stopped') return
    for (const run of this.routineRuns.values()) {
      if (run.cardId !== row.id) continue
      liveRuns.stop(run.cardId, 'the person, from its card')
    }
  }

  private async runRoutineTurn(run: RoutineRunState, trigger: TriggerRow): Promise<RoutineRunResult> {
    const brain = mainBrain(this.brainDeps())
    if (!isBrain(brain)) return { text: brain.message, waiting: false, failed: true }
    if (brain.kind === 'plan') return this.runCliRoutine(run, trigger, brain)
    const resolved = { provider: brain.provider, model: brain.model, current: this.settings.get() }
    const inProfile = this.routineProfile(trigger)

    try {
      const memories = await this.store.list('memory')
      const goals = await this.store.list('goal')
      const tasks = await this.store.list('task')
      const first = userMsg(trigger.prompt)
      const history: Msg[] = [first]
      const system = buildSystemPrompt({
        settings: resolved.current,
        now: new Date(this.now()),
        platform: process.platform,
        memories,
        goals,
        tasks,
        latestUserText: trigger.prompt,
        role: 'routine',
        routineName: trigger.name,
        promptRules: await promptRulesFor(this.store),
        environment: this.environment(),
        ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
        // The profile this run works in, said to the run itself, so it knows which accounts it has (3 Dec 2026).
        ...(inProfile.profile === null ? {} : { profile: inProfile.profile, learnedNames: inProfile.learnedNames }),
      })

      const controller = run.controller
      const context = this.toolContext(controller.signal, 'routine', MAIN_CHAT, run, inProfile.id)
      const loop = new AgentLoop({ provider: resolved.provider, model: resolved.model, tools: this.tools })
      const text = await loop.run(system, history, context, {
        signal: controller.signal,
        // Its steps show on its own card, never another run's.
        onEvent: async (event) => {
          if (event.type === 'tool_started') this.routineStep(run, toolStepLabel(event.call.name))
        },
      })

      if (run.waiting) return { text: WAITING_FOR_USER, waiting: true }
      const summary = text.trim()
      return {
        text: `${noProfileNote(inProfile.gone)}${summary === '' ? 'The routine finished without a summary.' : summary}`,
        waiting: false,
      }
    } catch (error) {
      return { text: `${noProfileNote(inProfile.gone)}${friendlyError(error)}`, waiting: false, failed: true }
    }
  }

  // ---- running a turn ---------------------------------------------------------------------

  private async begin(
    line: ChatLine,
    text: string,
    images: string[],
    user: { text: string; meta: string } | null,
    leaseId?: string,
    /** A message another brain stored; `accepted` is called once this turn's lease is stored (runPosted). */
    posted?: { id: string; createdAt: number; accepted?: () => void },
    /** Known by the caller: this turn answers only messages he sent on from another chat (ChatLine.copied). */
    copied?: boolean,
  ): Promise<void> {
    // Quitting: no new turn starts (his messages wait in their rows, undelivered, for the next start).
    if (this.disposing) return
    line.running = true
    line.lastSaid = ''
    delete line.backgroundSaid
    line.toldHim = false
    line.sentToMain = []
    line.blockedTasks.clear()
    // What he asked for last: the commit title of the turn's work (gitEnd).
    if (user !== null && isOwnMessage({ kind: 'user', ...user })) line.goal = user.text
    const controller = new AbortController()
    line.controller = controller

    let error: string | undefined
    let lease: string | null = null
    /** A project chat's turn ended with its task not reported done: one automatic check follows (task-check.ts). */
    let checkTask = false
    /** It answered a message he sent on, so the main agent is not told: he is, on his phone (devices/reply-wake.ts). */
    let tellHim = false
    const cardsBefore = new Set(this.state(line.chat).waiting)
    try {
      const scope = user !== null ? sendScope.getStore() : undefined
      const once = scope !== undefined && !scope.rowUsed ? scope : undefined
      if (once !== undefined) once.viaBegin = true
      const userRow = user !== null ? await this.addUserItem(line.chat, user.text, user.meta) : null
      this.turnRow.set(line.chat, userRow?.id ?? posted?.id ?? '')
      let origin = userRow ?? (posted === undefined ? null : await this.store.get('chat_item', posted.id))
      if (origin === null && line.replyTo === undefined) {
        origin = (await listWhere(this.store, 'chat_item', { chat: line.chat, kind: 'user', newestFirst: true, limit: 1 }))[0] ?? null
      }
      if (origin !== null) {
        line.replyVisibility = rowVisibility(origin)
        line.replyTo = origin.id
      }
      // Looked at for every turn by itself, never carried on from the last one: unless it surely answers only messages
      // he sent on, the main agent is told of its end.
      const own = userRow ?? (posted === undefined ? null : origin)
      line.copied = copied ?? (own !== null && isCopyRow(own.id) && isOwnMessage(own))

      // His message, typed here or sent from another device (posted): the request every send in this turn belongs to.
      // 9 Dec 2026: a message from his phone answered on another brain carried none, so every Slack and Outlook send
      // he asked for was held as "no request from the person".
      const asked = userRow?.id ?? posted?.id
      if (asked !== undefined) line.requestId = (await requestFromMessage(this.store, asked))?.id ?? ''
      const fixedLease = leaseId ?? once?.leaseId
      lease = this.devices?.leases?.begin({ kind: 'turn', chatId: line.chat, messageId: userRow?.id ?? posted?.id ?? '', prompt: user?.text ?? text, ...(fixedLease === undefined ? {} : { id: fixedLease }) }) ?? null
      line.leaseId = lease
      // The lease is stored before anyone hears the turn started, so a brain that dies right after can be taken over.
      await this.devices?.leases?.settled?.()
      if (userRow !== null && userRow.id.startsWith('project-end-')) await this.patchMeta(userRow.id, { delivered: true })
      once?.accepted()
      posted?.accepted?.()
      this.emitFor(line.chat, { type: 'run_started' })
      // His own message (not another agent's, not a card answer) carries where he is right now.
      const presence = userRow !== null && isOwnMessage(userRow) ? await this.presenceNote(line.chat, userRow.meta) : ''
      const prompt = await this.withContextNotes(line, text, presence)
      await this.gitBegin(line.chat)
      error = await this.drive(line, prompt, images, controller.signal)
      await this.gitEnd(line.chat, user?.text ?? line.goal, controller.signal.aborted)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
      throw caught
    } finally {
      this.git?.drop(`chat:${line.chat}`)
      try {
      if (!this.disposing && line.chat !== MAIN_CHAT) {
        const ours = lease === null || (await this.devices?.leases?.stillOurs?.(lease)) !== false
        if (ours) {
          const state = projectEndState({ aborted: controller.signal.aborted, failed: error !== undefined, waiting: this.state(line.chat).waiting.length > 0, blocked: line.blockedTasks.size > 0 })
          const turn = lease ?? (this.turnRow.get(line.chat) || randomUUID())
          const activities = await listWhere(this.store, 'chat_item', { chat: line.chat, kind: 'activity', contains: 'messageMainHash' })
          const saved = activities.map((row) => parseMeta(row.meta)).filter((meta) => meta['projectTurn'] === turn).map((meta) => meta['messageMainHash']).filter((value): value is string => typeof value === 'string')
          // Reported to the main agent this turn (message_main): that report is the one it gets, once (8 Dec 2026).
          const reported = line.sentToMain.length > 0 || saved.length > 0
          // The task the main agent gave is not reported done: the agent is asked once more (task-check.ts), bounded.
          // A turn answering his own message is his, never checked (and costs no read).
          if (line.copied === true) {
            // A card this turn left tells him by itself; one that was there before says nothing about this turn.
            const cards = this.state(line.chat).waiting.filter((card) => !cardsBefore.has(card))
            for (const card of cards) line.copiedCards.add(card)
            tellHim = !reported && !controller.signal.aborted && cards.length === 0 && line.lastSaid.trim() !== ''
          }
          checkTask = !reported && state === 'finished' && line.replyVisibility === 'background' && taskCheckDue(await listWhere(this.store, 'chat_item', { chat: line.chat, kind: 'user', newestFirst: true, limit: TASK_CHECK_LOOKBACK }), { state, reported })
          if (!checkTask && !reported && line.copied !== true && line.lastSaid.trim() !== '') await forwardProjectTurnEnd({ store: this.store, chat: line.chat, turn, state, text: line.lastSaid, alreadySent: line.sentToMain, alreadySentHashes: saved, ...(lease !== null && this.devices?.leases?.claimProjectForward !== undefined ? { claimReplicated: () => this.devices!.leases!.claimProjectForward!(lease!, line.chat), releaseReplicated: () => this.devices!.leases!.releaseProjectForward?.(lease!, line.chat) ?? Promise.resolve() } : {}), deliver: (note, rowId) => new Promise<void>((resolve, reject) => {
            sendScope.run({ rowId, leaseId: 'lease-' + rowId, rowUsed: false, viaBegin: false, accepted: resolve }, () => {
              void this.deliver(note, MAIN_CHAT, undefined, 'background').catch(reject)
            })
          }) }).catch(() => undefined)
        }
      }
      } catch { /* A relay failure must not strand the project chat in the running state. */ }
      // Persist the final reply before listeners observe an idle chat or a completed lease.
      if (error === undefined && line.chat === MAIN_CHAT && !controller.signal.aborted) await this.surfaceBackgroundReply(line)
      if (lease !== null && !this.disposing) this.devices?.leases?.end(lease, error === undefined ? 'done' : 'failed', tellHim)
      line.leaseId = null
      if (line.controller === controller) line.controller = null
      line.running = false
      // The turn is over: its tabs close after a few idle minutes, unless the next turn browses again first.
      runEnded(browserOwnerOf('main', line.chat), MAIN_IDLE_MS)
      this.emitFor(line.chat, error === undefined ? { type: 'run_finished' } : { type: 'run_finished', error })
      // A turn that finished with a reply while the window was not in front of the person says so once.
      if (error === undefined) this.announceReply(line.chat)
      // Messages that landed in the last instant of the run, or while it was being stopped, still get an answer.
      // The app is quitting: what is still waiting stays undelivered in its rows, and the next start delivers it.
      const leftover = this.disposing ? [] : line.steer.splice(0)
      // Anything handed over but not yet marked (the run ended mid-step) is marked now: it is in the transcript.
      void this.delivered(line)
      if (leftover.length > 0) {
        void this.markDelivered(leftover)
        await this.adoptAudience(line, leftover)
        void this.begin(
          line,
          leftover.map((entry) => entry.text).join('\n\n'),
          leftover.flatMap((entry) => entry.images),
          null,
          undefined,
          undefined,
          onlyCopies(leftover),
        )
      } else if (checkTask && !this.disposing) {
        // Background, from the app: the project chat shows it under its quiet line, and it never rings him.
        void this.receive(line.chat, TASK_CHECK_TEXT, { from: 'system', name: TASK_CHECK_NAME, chat: '' }, 'background').catch(() => undefined)
      }
    }
  }

  /** A turn starts: the chat's project folder is looked at, so the turn's own changes can be told apart at the end. */
  private async gitBegin(chat: string): Promise<void> {
    if (this.git === null) return
    const folder = chat === MAIN_CHAT ? '' : projectFolderOf(await this.store.list('project').catch(() => []), chat)
    await this.git.begin(`chat:${chat}`, folder).catch(() => undefined)
  }

  /** The turn ended: its work is committed and pushed (Settings > Git). Only a problem is said in the chat. */
  private async gitEnd(chat: string, title: string, stopped: boolean): Promise<void> {
    if (this.git === null) return
    if (stopped || this.disposing) {
      this.git.drop(`chat:${chat}`)
      return
    }
    const ended = await this.git.end(`chat:${chat}`, title.split('\n')[0] ?? '').catch(() => ({ note: '', problem: false }))
    if (ended.problem && ended.note !== '') await this.notice(ended.note, chat)
  }

  /** Run a chat again after it was cut off (runtime/turns.ts), under the lease it had. Never waits for the run. */
  async resumeTurn(chat: string, leaseId: string, note: string): Promise<void> {
    const line = this.line(chat)
    if (line.running) {
      this.pushSteer(line, { id: randomUUID(), text: note, images: [], at: this.now() })
      this.emitFor(chat, { type: 'chat_changed' })
      return
    }
    const lease = await this.store.get('turn_lease', leaseId)
    const origin = lease?.messageId ? await this.store.get('chat_item', lease.messageId) : null
    // Other messages may have joined it before it was cut off: then it is one the main agent is told of.
    const since = origin === null ? [] : (await listWhere(this.store, 'chat_item', { chat, kind: 'user', newestFirst: true, limit: 50 })).filter((row) => row.createdAt >= origin.createdAt)
    void this.begin(line, note, [], null, leaseId, origin === null ? undefined : { id: origin.id, createdAt: origin.createdAt }, since.length > 0 && since.every((row) => isCopyRow(row.id)))
  }

  /**
   * How a tool another brain runs on this node reaches the person here (devices/device-tools.ts, s11): its question
   * and approval cards show in the same chat on this node and wait for an answer; a notification shows here.
   */
  deviceContext(chat: string, signal: AbortSignal, owner = '', request?: RequestSource): Pick<ToolContext, 'ask' | 'approve' | 'notify' | 'recordNote'> {
    const context = this.toolContext(signal, 'main', chat)
    const asker: Asker = owner.startsWith('helper:') ? 'helper' : owner === 'routine' ? 'routine' : owner === 'main' ? 'main' : owner.startsWith('chat:') ? 'project' : 'device'
    const actor = { asker, key: owner, request }
    return {
      ask: async (question, options, card, origin) => this.ask(question, options, signal, chat, card, origin, { ...actor, request: request === undefined ? undefined : await requestById(this.store, request.id) ?? undefined }),
      approve: async (summary, details, scope, origin) => this.approve(summary, details, signal, scope, chat, origin, { ...actor, request: request === undefined ? undefined : await requestById(this.store, request.id) ?? undefined }),
      notify: context.notify,
      recordNote: (title, body) => this.recordNote(title, body),
    }
  }

  /** meta.origin for a message: the device it came from (the node server says), else this node itself. */
  private originMeta(origin: JsonObject | undefined): JsonObject {
    const value = origin ?? (this.devices?.selfOrigin?.() as JsonObject | null | undefined) ?? null
    return value === null ? {} : { origin: value }
  }

  /** The prompt's lines on his devices and what the agent can do on them, when Devices is on. */
  private async devicesLine(): Promise<{ devicesLine?: string }> {
    const make = this.devices?.devicesLine
    if (make === undefined) return {}
    try {
      const line = await make()
      return line === '' ? {} : { devicesLine: line }
    } catch {
      return {}
    }
  }

  /** The prompt's line about where the newest message came from, when Devices is on. */
  private async deviceLine(chat: string): Promise<{ deviceLine?: string }> {
    const make = this.devices?.originLine
    if (make === undefined) return {}
    try {
      const line = await make(chat)
      return line === '' ? {} : { deviceLine: line }
    } catch {
      return {}
    }
  }

  private async continueAfterCard(prompt: string, chat: string, card: string): Promise<void> {
    const line = this.line(chat)
    const copied = line.copiedCards.delete(card)
    if (line.running) {
      // His answer to a card the run is no longer waiting on: handed over at its next step, like a message.
      this.pushSteer(line, { id: randomUUID(), text: prompt, images: [], at: this.now(), copied })
      this.emitFor(chat, { type: 'chat_changed' })
      return
    }
    await this.begin(line, prompt, [], null, undefined, undefined, copied)
  }

  private async drive(
    line: ChatLine,
    first: string,
    images: string[],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    let text = first
    let pendingImages = images
    let error: string | undefined

    for (;;) {
      error = await this.runTurn(line, text, pendingImages, signal)
      if (signal.aborted) break
      const queued = line.steer.splice(0)
      if (queued.length === 0) break
      // The completed answer belongs to the previous input, even when both share one running chat.
      if (line.chat === MAIN_CHAT) {
        if (error === undefined) await this.surfaceBackgroundReply(line)
        else delete line.backgroundSaid
        line.toldHim = false
      }
      await this.adoptAudience(line, queued)
      await this.markDelivered(queued)
      // Sent in the last instant of the turn: the next turn starts with them, in the order they were sent.
      text = queued.map((entry) => entry.text).join('\n\n')
      pendingImages = queued.flatMap((entry) => entry.images)
    }
    return error
  }

  /**
   * What the chat's agent should know before this turn: where things stood before New chat, and for a branched chat
   * with no transcript of its own, the conversation it was branched from.
   */
  private async withContextNotes(line: ChatLine, text: string, presence = ''): Promise<string> {
    // Only the rows these notes use, each found inside the database by its flag: reading every message of the main
    // chat on every turn took up to 3.7 s on the main thread with a dozen helpers working (30 Oct 2026).
    const chat = line.chat
    const flagged = async (kind: string, flag: string): Promise<ChatItem[]> => listWhere(this.store, 'chat_item', { chat, kind, contains: `\\"${flag}\\":true` })
    const notes: string[] = []

    const carry = await this.carriedSummary(await flagged('notice', 'divider'), chat)
    if (carry !== '') notes.push(`[The user started fresh in this chat. Where things stood before (for you to keep in mind; do not repeat it back):]\n${carry}\n[End of where things stood.]`)

    const handoff = (await flagged('notice', 'handoff')).find((row) => parseMeta(row.meta)['handoff'] === true)
    if (handoff !== undefined) {
      const before = await listWhere(this.store, 'chat_item', { chat, kinds: ['user', 'agent', 'report', 'notice', 'helper'], before: handoff.createdAt + 1 })
      const history = handoffText(before.filter((row) => row.createdAt <= handoff.createdAt))
      if (history !== '') notes.push(`[This chat was branched from an earlier conversation. Here it is up to the branch point, so you have its context:]\n${history}\n[End of the earlier conversation.]`)
      await this.patchMeta(handoff.id, { handoff: false })
    }

    // Last, right before his words: where he is as he sends them.
    if (presence !== '') notes.push(presence)
    return notes.length === 0 ? text : `${notes.join('\n\n')}\n\n${text}`
  }

  /**
   * After New chat in the main thread: the summary the memory service wrote onto the divider (memory/service.ts
   * compressChat), handed over once, on the first turn after it. The summary may still be on its way: it is waited
   * for a little, and if it never comes the last messages before the divider stand in for it.
   */
  private async carriedSummary(rows: ChatItem[], chat: string): Promise<string> {
    const divider = rows.filter((row) => row.kind === 'notice' && parseMeta(row.meta)['divider'] === true).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (divider === undefined) return ''
    let meta = parseMeta(divider.meta)
    if (meta['compress'] === undefined || meta['carried'] === true) return ''
    for (let waited = 0; meta['compress'] === 'pending' && waited < CARRY_WAIT_MS; waited += 500) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      meta = parseMeta((await this.store.get('chat_item', divider.id))?.meta ?? '{}')
    }
    let carry = typeof meta['carry'] === 'string' ? meta['carry'].trim() : ''
    if (carry === '') {
      const lastWords = await listWhere(this.store, 'chat_item', { chat, kinds: ['user', 'agent'], before: divider.createdAt, limit: 40, newestFirst: true })
      carry = lastWords
        .filter((row) => row.createdAt < divider.createdAt && (row.kind === 'user' || row.kind === 'agent') && row.text.trim() !== '')
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-10)
        .map((row) => `${row.kind === 'user' ? 'User' : 'You'}: ${clip(row.text.trim(), 600)}`)
        .join('\n')
    }
    await this.patchMeta(divider.id, { carried: true })
    return carry
  }

  /**
   * The main agent's tool budget for one turn (8 Dec 2026, his rule: at most MAIN_ACTION_STEPS tool calls a turn, then
   * helpers do the rest). Only the main chat's agent: a project chat's agent works its project without a cap.
   */
  private turnBudget(chat: string): StepBudget | null {
    return chat === MAIN_CHAT ? new StepBudget() : null
  }

  /** This turn's tools: every call counted against the budget when there is one (budget.ts). */
  private turnTools(chat: string, budget: StepBudget | null): Tool[] {
    return budget === null || chat !== MAIN_CHAT ? this.tools : cappedTools(this.tools, budget)
  }

  /** The cap as the prompt states it (main chat only). */
  private capPrompt(chat: string): { toolCap?: number } {
    return chat === MAIN_CHAT ? { toolCap: new StepBudget().max } : {}
  }

  private async runTurn(
    line: ChatLine,
    text: string,
    images: string[],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const chat = line.chat
    const brain = await pickBrain(this.brainDeps(), chat)
    if (!isBrain(brain)) {
      await this.notice(brain.message, chat)
      return undefined
    }
    if (brain.kind === 'plan') return this.runCliTurn(line, text, images, signal, brain)
    const { model } = brain
    const provider = this.pictures(brain, chat)
    const current = this.settingsFor(chat)

    const memories = await this.store.list('memory')
    const goals = await this.store.list('goal')
    const tasks = await this.store.list('task')
    const history = await this.loadHistory(chat)
    const first = userMsg(text, images)
    history.push(first)
    await this.appendTurn(first, chat, signal)

    const baseSystem = buildSystemPrompt({
      settings: current,
      now: new Date(this.now()),
      platform: process.platform,
      memories,
      goals,
      tasks,
      latestUserText: text,
      role: 'main',
      helperModel: model,
      helperModels: await this.helperModels(chat),
      liveHelpers: this.helpers?.live() ?? [],
      ...this.capPrompt(chat),
      ...this.profilePrompt(),
      ...(await this.projectPrompt(chat)),
      ...(await this.deviceLine(chat)),
      ...(await this.devicesLine()),
      promptRules: await promptRulesFor(this.store),
      environment: this.environment(),
      ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
    })
    // His recent Live calls, in full: the main agent answers "what did I ask on the call?" from the real words (runtime/live-calls.ts).
    const system = baseSystem + (await this.liveCallPrompt(chat))
    const context = this.toolContext(signal, 'main', chat)
    const loop = new AgentLoop({ provider, model, tools: this.turnTools(chat, this.turnBudget(chat)) })

    try {
      // A message sent while it works is read between steps, after the step in flight: no bell, nothing cut off.
      await loop.run(system, history, context, {
        onEvent: (event) => {
          // A new model step makes any previous tool-step text intermediate, even if the final step says nothing.
          if (event.type === 'thinking') delete line.backgroundSaid
          return this.render(event, chat)
        },
        onAppend: (message) => this.appendTurn(message, chat, signal),
        onAmend: (message) => this.amendTurn(line, message, signal),
        incoming: () => this.takeSteer(line),
        delivered: () => this.delivered(line),
        notePrefix: '',
        signal,
      })
      if (signal.aborted) await this.stoppedNotice(line)
      return undefined
    } catch (error) {
      if (signal.aborted) {
        await this.stoppedNotice(line)
        return undefined
      }
      const message = friendlyError(error, this.imageFacts(brain))
      await this.notice(message, chat)
      return message
    }
  }

  /**
   * The provider for one turn, with pictures handled: a gateway refusal is retried on a fresh routing session, and a
   * model that really takes no pictures is swapped for one turn (the chat's own model never changes).
   */
  private pictures(brain: Extract<Brain, { kind: 'api' }>, chat: string): LlmProvider {
    this.vision.prepare(brain.account)
    return this.vision.wrap(brain.provider, {
      account: brain.account,
      model: brain.model,
      refresh: () => providerForAccount(this.brainDeps(), brain.account, brain.model, freshImageSession()) ?? brain.provider,
      onSwitch: (other) => {
        void this.notice(`Looked at the picture with ${other} for this turn.`, chat)
      },
    })
  }

  /** What the chat may say about pictures when a provider call fails: only what the catalogue or a refusal proved. */
  private imageFacts(brain: Brain): ImageFacts {
    if (brain.kind !== 'api') return {}
    const support = this.vision.supportFor(brain.account, brain.model)
    return { modelTakesNoImages: support.state === 'no' && (support.source === 'catalogue' || support.source === 'learned') }
  }

  // ---- running on an installed AI tool (the person's own plan) ---------------------------------

  /** The PROFILES section's input for the main agent, or nothing when there are no profiles. */
  private profilePrompt(): { profiles?: AgentProfileInfo[]; learnedNames?: Record<string, string> } {
    if (this.profilesView === undefined) return {}
    try {
      return this.profilesView()
    } catch {
      return {}
    }
  }

  /**
   * What the prompt says about projects: in a project chat, the project it belongs to (its description, folder and
   * the profile its helpers use); in the main thread, the projects there are.
   */
  private async projectPrompt(chat: string): Promise<{ project?: ProjectContext | null; projectNames?: string[] }> {
    try {
      const projects = await this.store.list('project')
      const project = chat === MAIN_CHAT ? undefined : projects.find((each) => each.chats.includes(chat))
      if (project === undefined) return chat === MAIN_CHAT ? { projectNames: projects.filter((each) => !each.hidden).map((each) => each.name) } : {}
      const profiles = this.profilePrompt().profiles ?? []
      const profile = profiles.find((each) => each.id === project.profile) ?? profiles.find((each) => each.general)
      return {
        project: { id: project.id, name: project.name, description: project.description, path: project.path, profile: profile?.name ?? 'General' },
      }
    } catch {
      return {}
    }
  }

  /** This computer's settings, with the placing computer's commands-and-files choice for a chat placed here. */
  private settingsFor(chat: string): Settings {
    const own = this.settings.get()
    const shell = chat === MAIN_CHAT ? undefined : this.devices?.shellFor?.(chat)
    return shell === undefined ? own : { ...own, shell }
  }

  /** The recent Live calls as the main agent reads them ('' for a project chat, a routine or when there were none). */
  private async liveCallPrompt(chat: string): Promise<string> {
    if (chat !== MAIN_CHAT) return ''
    try {
      return liveCallSection(await listWhere(this.store, 'chat_item', { kind: 'call', newestFirst: true, limit: 12 }), this.now())
    } catch {
      return ''
    }
  }

  private async cliSystem(text: string, role: 'main' | 'routine', routineName: string | undefined, chat: string, cli: CliId, profile: AgentProfileInfo | null = null): Promise<string> {
    return (await this.cliSystemBase(text, role, routineName, chat, cli, profile)) + (role === 'main' ? await this.liveCallPrompt(chat) : '')
  }

  private async cliSystemBase(text: string, role: 'main' | 'routine', routineName: string | undefined, chat: string, cli: CliId, profile: AgentProfileInfo | null = null): Promise<string> {
    const current = role === 'main' ? this.settingsFor(chat) : this.settings.get()
    return buildSystemPrompt({
      settings: current,
      now: new Date(this.now()),
      platform: process.platform,
      memories: await this.store.list('memory'),
      goals: await this.store.list('goal'),
      tasks: await this.store.list('task'),
      latestUserText: text,
      role,
      ...(routineName === undefined ? {} : { routineName }),
      helperModel: cli === 'codex' ? 'Codex' : cli === 'antigravity' ? 'Gemini' : 'Claude',
      helperModels: await this.helperModels(chat),
      liveHelpers: this.helpers?.live() ?? [],
      ...(profile === null ? {} : { profile }),
      ...this.profilePrompt(),
      ...(role === 'main' ? await this.projectPrompt(chat) : {}),
      ...(role === 'main' ? await this.deviceLine(chat) : {}),
      ...(role === 'main' ? this.capPrompt(chat) : {}),
      ...(await this.devicesLine()),
      canDelegate: this.helpers !== undefined,
      promptRules: await promptRulesFor(this.store),
      environment: this.environment(),
      ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
    })
  }

  private async runCliTurn(line: ChatLine, text: string, images: string[], signal: AbortSignal, brain: Brain & { kind: 'plan' }): Promise<string | undefined> {
    const chat = line.chat
    if (this.cli === undefined) {
      await this.notice('This build cannot run on a plan. Add an API key account in Settings to start.', chat)
      return undefined
    }
    this.emitFor(chat, { type: 'thinking', step: 1 })
    // The main agent's hard cap: its app tools count here, the engine's own tools in `refuse` (Claude) or as they run (Codex).
    const budget = this.turnBudget(chat)
    let result: { text: string; error?: string }
    // What another computer of his said and did in this chat since this one's engine last answered here.
    const gap = await this.crossBrainNote(chat)
    const prompt = gap === '' ? text : `${gap}\n\n${text}`
    // A project chat works in its project's folder (the engine's working folder, with the access the person chose).
    const folder = chat === MAIN_CHAT ? '' : projectFolderOf(await this.store.list('project').catch(() => []), chat)
    // The chat's stretch since its newest New chat: a plan session from before it is not resumed, whichever device
    // the button was pressed on (8 Dec 2026: the server kept the old conversation after New chat on the PC).
    const epoch = latestDividerId(await listWhere(this.store, 'chat_item', { kind: 'notice', chat }).catch(() => []))
    try {
      result = await this.cli.turn({
        cli: brain.cli,
        accountId: brain.account.id,
        epoch,
        failover: failoverIds(this.settings.get(), 'main', brain.account.id),
        thread: threadFor(chat),
        tools: this.turnTools(chat, budget),
        system: await this.cliSystem(text, 'main', undefined, chat, brain.cli),
        prompt,
        images,
        // A message sent while it works reaches it as a message of its own, through the engine's own input.
        messages: this.turnMessages(line, budget),
        ...(budget === null ? {} : { refuse: (name: string) => budget.take(name) }),
        ...(brain.model === '' ? {} : { model: brain.model }),
        ...(folder === '' ? {} : { folder }),
        context: this.toolContext(signal, 'main', chat),
        signal,
        onEvent: async (event) => {
          // Codex runs its own shell without asking first: those steps count towards the cap as they start.
          if (budget !== null && brain.cli === 'codex' && event.type === 'tool_started') budget.take(event.call.name)
          await this.render(event, chat)
        },
        ...(chat === MAIN_CHAT ? { onTurnCompleted: async () => {
          await line.audienceReady
          if (!signal.aborted) await this.surfaceBackgroundReply(line)
          line.toldHim = false
        } } : {}),
        onCall: async (call) => {
          if (this.git !== null && !isInterruptible(call.name, (call.input ?? {}) as Record<string, unknown>)) await this.git.touch(`chat:${chat}`, call.input).catch(() => undefined)
          await this.startActivity({ t: 'call', id: call.id, name: call.name, input: call.input }, chat)
        },
        onResult: async (call, output, isError) => {
          await this.finishActivity({ t: 'call', id: call.id, name: call.name, input: call.input }, output, isError, chat)
        },
      })
    } finally {
      await this.markHeard(chat).catch(() => undefined)
    }
    if (signal.aborted) {
      await this.stoppedNotice(line)
      return undefined
    }
    if (result.error !== undefined) {
      await this.notice(result.error, chat)
      return result.error
    }
    return undefined
  }

  /** The rows of this chat this computer's engine has seen (their ids), or null when it has never answered here. */
  private heard(chat: string): Set<string> | null {
    const key = `ctx_seen:${chat}`
    const raw = this.localMarks?.get(key) ?? this.memoryMarks.get(key) ?? null
    if (raw === null) return null
    try {
      const ids = JSON.parse(raw) as unknown
      return Array.isArray(ids) ? new Set(ids.filter((id): id is string => typeof id === 'string')) : null
    } catch {
      return null
    }
  }

  /**
   * The note of what happened in this chat while this computer's engine was away, or ''. By row id, never by time:
   * a computer with a wrong clock writes rows that sort before ones this one has already seen (26 Nov 2026).
   */
  private async crossBrainNote(chat: string): Promise<string> {
    const seen = this.heard(chat)
    const current = this.turnRow.get(chat) ?? ''
    try {
      return await gapNote(
        {
          between: async () => {
            if (seen === null) {
              const conversation = await listWhere(this.store, 'chat_item', { chat, kinds: ['user', 'agent', 'report'], newestFirst: true, limit: FIRST_TURN_ROWS + 1 })
              const rows = conversation.filter((row) => row.id !== current)
              if (rows.length === 0) return []
              const oldest = rows.reduce((at, row) => Math.min(at, row.createdAt), Number.MAX_SAFE_INTEGER)
              return (await listWhere(this.store, 'chat_item', { chat, kinds: [...GAP_KINDS], since: oldest - 1, limit: 400 })).filter((row) => row.id !== current).sort((a, b) => a.createdAt - b.createdAt)
            }
            const newest = await listWhere(this.store, 'chat_item', { chat, kinds: [...GAP_KINDS], newestFirst: true, limit: SEEN_ROWS })
            return newest.filter((row) => row.id !== current && !seen.has(row.id)).sort((a, b) => a.createdAt - b.createdAt)
          },
        },
        null,
        0,
      )
    } catch {
      return ''
    }
  }

  /** The engine here has now seen everything in the chat. */
  private async markHeard(chat: string): Promise<void> {
    const newest = await listWhere(this.store, 'chat_item', { chat, kinds: [...GAP_KINDS], newestFirst: true, limit: SEEN_ROWS })
    if (newest.length === 0) return
    const key = `ctx_seen:${chat}`
    const value = JSON.stringify(newest.map((row) => row.id))
    this.memoryMarks.set(key, value)
    this.localMarks?.set(key, value)
  }

  private async runCliRoutine(run: RoutineRunState, trigger: TriggerRow, brain: Brain & { kind: 'plan' }): Promise<RoutineRunResult> {
    if (this.cli === undefined) return { text: 'This build cannot run routines on a plan.', waiting: false }
    const inProfile = this.routineProfile(trigger)
    const controller = run.controller
    const result = await this.cli.turn({
      cli: brain.cli,
      accountId: brain.account.id,
      failover: failoverIds(this.settings.get(), 'main', brain.account.id),
      thread: 'routine',
      tools: this.tools,
      system: await this.cliSystem(trigger.prompt, 'routine', trigger.name, MAIN_CHAT, brain.cli, inProfile.profile),
      prompt: trigger.prompt,
      ...(brain.model === '' ? {} : { model: brain.model }),
      context: this.toolContext(controller.signal, 'routine', MAIN_CHAT, run, inProfile.id),
      signal: controller.signal,
      // Its steps show on its own card (the engine's own tools and ours).
      onEvent: async (event) => {
        if (event.type === 'tool_started') this.routineStep(run, toolStepLabel(event.call.name))
      },
      onCall: async (call) => this.routineStep(run, toolStepLabel(call.name)),
      onResult: async () => undefined,
    })
    if (run.waiting) return { text: WAITING_FOR_USER, waiting: true }
    if (result.error !== undefined) return { text: `${noProfileNote(inProfile.gone)}${result.error}`, waiting: false, failed: true }
    const summary = result.text.trim()
    return { text: `${noProfileNote(inProfile.gone)}${summary === '' ? 'The routine finished without a summary.' : summary}`, waiting: false }
  }

  /**
   * One plain model call with no tools, on whatever the person runs (their API key or their plan). Used to file a
   * chat into memory and for the end-of-day pass. Throws with a plain message when it cannot answer.
   */
  async oneShot(system: string, prompt: string, signal?: AbortSignal): Promise<string> {
    const brain = mainBrain(this.brainDeps())
    if (!isBrain(brain)) throw new Error(brain.message)
    if (brain.kind === 'plan') {
      if (this.cli === undefined) throw new Error('This build cannot run on a plan.')
      const controller = new AbortController()
      const abort = (): void => controller.abort()
      signal?.addEventListener('abort', abort)
      const timer = setTimeout(abort, 300_000)
      try {
        const result = await this.cli.turn({
          cli: brain.cli,
          accountId: brain.account.id,
          failover: failoverIds(this.settings.get(), 'main', brain.account.id),
          thread: 'routine',
          tools: [],
          system,
          prompt,
          ...(brain.model === '' ? {} : { model: brain.model }),
          context: this.toolContext(controller.signal, 'routine'),
          signal: controller.signal,
          onEvent: async () => undefined,
          onCall: async () => undefined,
          onResult: async () => undefined,
        })
        if (controller.signal.aborted) throw new Error('The model took too long to answer.')
        if (result.error !== undefined) throw new Error(result.error)
        return result.text
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
    }
    try {
      const completion = await brain.provider.complete(system, [userMsg(prompt)], [], brain.model, 8192)
      return msgText(completion.message)
    } catch (error) {
      throw new Error(friendlyError(error))
    }
  }

  /** Who each plan account is signed in as, its plan and usage (Settings > AI cards). */
  async accountStatus(): Promise<AiAccountStatus[]> {
    if (this.cli === undefined) return []
    return this.cli.status(accountsOf(this.settings.get()))
  }

  /** The chosen plan's own sign-in, then the same tiny check. */
  /** The engine an account runs on: the account's own plan, else the old single choice. */
  private cliOf(accountId?: string): CliId {
    const account = accountId === undefined ? null : accountById(this.settings.get(), accountId)
    if (account !== null && account.kind !== 'api') return account.kind
    const legacy = this.settings.get().cli
    return legacy === 'codex' ? 'codex' : legacy === 'antigravity' ? 'antigravity' : 'claude'
  }

  async planModels(accountId?: string): Promise<Array<{ id: string; label: string; line: string }>> {
    if (this.cli === undefined) return []
    return this.cli.models(this.cliOf(accountId), accountId)
  }

  async cliLogin(accountId?: string, mode: 'window' | 'code' = 'window'): Promise<{ ok: boolean; message: string }> {
    if (this.cli === undefined) return { ok: false, message: 'This build cannot run on a plan.' }
    // The sign-in page opens in the app's own private window (openSignInWindow), never the default browser.
    let signedIn: { ok: boolean; message: string }
    try {
      signedIn = await this.cli.login(this.cliOf(accountId), (url) => this.openSignInWindow(url, accountId ?? ''), accountId, { mode })
    } catch (error) {
      // The engine could not even be started: say that in words he can act on, never a dead card (11 Dec 2026).
      return { ok: false, message: `The sign-in could not be started: ${error instanceof Error ? error.message : 'the program did not run'}.` }
    }
    if (!signedIn.ok) return signedIn
    // The login is in. The test message only says whether the plan answers NOW (a limit, a network blip): a failure
    // there must not read as "you are not signed in" (11 Dec 2026).
    const checked = await this.checkCli(accountId)
    if (checked.ok) return { ok: true, message: signedIn.message.replace(/\.$/, '') + ' and working on your plan.' }
    return { ok: false, message: `${signedIn.message.replace(/\.$/, '')}, but the test message did not get an answer: ${checked.message}` }
  }

  /** Claude's sign-in page shows a code: it is pasted on the account's card and goes to the engine. */
  signInCode(accountId: string, code: string): boolean {
    return this.cli?.submitSignInCode(accountId, code) ?? false
  }

  cancelSignIn(accountId: string): void {
    this.cli?.cancelSignIn(accountId)
  }

  /** One tiny real turn, so onboarding and Settings can say whether the person's plan works here. */
  async checkCli(accountId?: string): Promise<{ ok: boolean; message: string }> {
    if (this.cli === undefined) return { ok: false, message: 'This build cannot run on a plan.' }
    const cli = this.cliOf(accountId)
    const name = cli === 'claude' ? 'Claude' : 'Codex'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 90_000)
    try {
      const result = await this.cli.turn({
        cli,
        ...(accountId === undefined ? {} : { accountId }),
        thread: 'routine',
        tools: [],
        system: 'Reply with exactly the word OK and nothing else.',
        prompt: 'Reply with exactly the word OK.',
        context: this.toolContext(controller.signal, 'routine'),
        signal: controller.signal,
        onEvent: async () => undefined,
        onCall: async () => undefined,
        onResult: async () => undefined,
      })
      if (controller.signal.aborted) return { ok: false, message: `${name} took too long to answer. Try again.` }
      if (result.error !== undefined) return { ok: false, message: result.error }
      const who = this.cli.identity(cli, accountId)
      const as = who.email === '' ? '' : ` as ${who.email}${who.plan === '' ? '' : ` (${who.plan})`}`
      return { ok: true, message: `${name} is signed in${as} and working on your plan.` }
    } finally {
      clearTimeout(timer)
    }
  }

  // ---- rendering into chat rows -----------------------------------------------------------

  private async render(event: AgentEvent, chat: string = MAIN_CHAT): Promise<void> {
    // Frozen long enough for another brain to take this turn: it says and does nothing more until that is settled.
    if (event.type === 'said' || event.type === 'tool_started') {
      const line = this.line(chat)
      const lease = line.leaseId
      if (lease !== null && (await this.devices?.leases?.stillOurs?.(lease)) === false) {
        line.controller?.abort()
        return
      }
    }
    switch (event.type) {
      case 'thinking':
        this.emitFor(chat, { type: 'thinking', step: event.step })
        return
      case 'said': {
        if (event.text.trim() === '') return
        const line = this.line(chat)
        await line.audienceReady
        const visibility = event.userFacing === true ? 'foreground' : line.replyVisibility ?? 'foreground'
        // A turn answering another agent with nothing for him says QUIET: nothing is written, nothing rings.
        if (chat === MAIN_CHAT && visibility === 'background' && isQuietReply(event.text)) {
          // QUIET is the turn's last word for him: what it said before stays background too.
          delete line.backgroundSaid
          return
        }
        const audience = chat === MAIN_CHAT ? { visibility, replyTo: line.replyTo ?? '', ...(event.userFacing === true ? { userFacing: true } : {}) } : {}
        const said = await this.store.upsert('chat_item', { kind: 'agent', text: event.text, meta: JSON.stringify({ ...chatTag(chat), ...audience }) })
        // Only a reply addressed to the person may announce a finished main-chat turn.
        if (chat !== MAIN_CHAT || visibility === 'foreground') line.lastSaid = event.text
        if (chat === MAIN_CHAT) {
          if (event.userFacing === true) line.toldHim = true
          if (visibility === 'background') line.backgroundSaid = { id: said.id, text: event.text }
          else delete line.backgroundSaid
        }
        this.emitFor(chat, { type: 'chat_changed' })
        return
      }
      case 'tool_started':
        if (this.git !== null && !isInterruptible(event.call.name, (event.call.input ?? {}) as Record<string, unknown>)) await this.git.touch(`chat:${chat}`, event.call.input).catch(() => undefined)
        await this.startActivity(event.call, chat)
        return
      case 'tool_finished':
        await this.finishActivity(event.call, event.result, event.isError, chat)
        return
      case 'interrupted':
        // Only a helper's loop is ever cut short for a message (a steer); a chat's agent never is, so nothing to show.
        return
    }
  }

  private async startActivity(call: ToolCallBlock, chat: string = MAIN_CHAT): Promise<void> {
    const summary = describeCall(call)
    // What it is running, so the row shows the command while it works.
    const run = runStarted(call)
    const row = await this.store.upsert('chat_item', {
      kind: 'activity',
      text: summary,
      meta: JSON.stringify({ tool: call.name, status: 'running', summary, ...(run === null ? {} : { run }), ...chatTag(chat), ...this.audienceOf(chat, call.name) }),
    })
    this.activities.set(call.id, { id: row.id, text: summary, started: Date.now() })
    this.emitFor(chat, { type: 'chat_changed' })
  }

  private async finishActivity(call: ToolCallBlock, result: string, isError: boolean, chat: string = MAIN_CHAT): Promise<void> {
    if (call.name === 'task_update' && !isError && typeof call.input?.['id'] === 'string' && typeof call.input?.['status'] === 'string' && result.startsWith('Task #')) {
      const blocked = this.line(chat).blockedTasks
      if (call.input['status'] === 'blocked') blocked.add(call.input['id'])
      else blocked.delete(call.input['id'])
    }
    if (call.name === 'message_main' && !isError && result.trim() === 'Sent to the main agent.' && typeof call.input?.['message'] === 'string') {
      this.line(chat).sentToMain.push(call.input['message'])
    }
    const activity = this.activities.get(call.id)
    this.activities.delete(call.id)
    // An error line can quote the command or its output, so it is redacted like the run record.
    const summary = isError ? clip(redactSecrets(result.split('\n')[0] ?? result), MAX_RESULT_CHARS) : describeCall(call)
    const meta: JsonObject = { tool: call.name, status: isError ? 'error' : 'done', summary, ...chatTag(chat), ...this.audienceOf(chat, call.name) }
    if (call.name === 'message_main' && !isError && result.trim() === 'Sent to the main agent.' && typeof call.input?.['message'] === 'string') {
      meta['projectTurn'] = this.line(chat).leaseId ?? this.turnRow.get(chat) ?? ''
      meta['messageMainHash'] = createHash('sha256').update(call.input['message'].trim()).digest('hex')
    }
    const run = await finishRun(call, result, isError, activity?.started ?? Date.now())
    if (run !== null) meta['run'] = run as unknown as JsonObject
    const text = isError ? `${activity?.text ?? describeCall(call)} failed` : activity?.text ?? summary

    if (activity !== undefined) {
      await this.store.upsert('chat_item', {
        id: activity.id,
        kind: 'activity',
        text,
        meta: JSON.stringify(meta),
      })
    } else {
      await this.store.upsert('chat_item', { kind: 'activity', text, meta: JSON.stringify(meta) })
    }
    this.emitFor(chat, { type: 'chat_changed' })
  }

  private async notice(text: string, chat: string = MAIN_CHAT): Promise<void> {
    // Quitting: a turn cut off now is resumed at the next start; no "Stopped" or error line for it.
    if (this.disposing) return
    await this.store.upsert('chat_item', { kind: 'notice', text, meta: JSON.stringify({ ...chatTag(chat), ...this.audienceOf(chat) }) })
    this.emitFor(chat, { type: 'chat_changed' })
  }

  /**
   * The audience flag for a row written into `chat` now (shared/sender.ts turnAudienceMeta): while the main chat's turn
   * answers another agent, its steps and lines are background like its replies, so they never reach his conversation
   * (8 Dec 2026). A file sent to him stays his.
   */
  private audienceOf(chat: string, tool = ''): { visibility?: ChatVisibility } {
    return turnAudienceMeta(chat, chat === MAIN_CHAT ? this.lines.get(chat)?.replyVisibility : undefined, tool)
  }

  private async addUserItem(chat: string, text: string, meta: string): Promise<ChatItem> {
    const scope = sendScope.getStore()
    const claim = scope !== undefined && !scope.rowUsed
    if (claim) scope.rowUsed = true
    const row = await this.store.upsert('chat_item', { ...(claim ? { id: scope.rowId } : {}), kind: 'user', text, meta })
    this.emitFor(chat, { type: 'chat_changed' })
    // Joining running work has no lease of its own: stored is accepted. A new turn says so once its lease is stored.
    if (claim && !scope.viaBegin) scope.accepted()
    return row
  }

  /** Merge fields into a row's meta. An empty string removes the field. */
  /**
   * The final words of a main-chat turn that answered another agent (a helper's result, a project's report, a routine)
   * are shown to him and ring once (8 Dec 2026). They used to stay background unless the agent called message_user,
   * and on the server it never did: 53 of its answers in one day ("the release went live", "the email went to Londa")
   * were hidden from his chat, and the only copy he saw was a notification. The agent says QUIET when nothing in the
   * report matters to him; its words before the last stay background. Never throws.
   */
  private async surfaceBackgroundReply(line: ChatLine): Promise<void> {
    const said = line.backgroundSaid
    delete line.backgroundSaid
    if (said === undefined || line.toldHim === true || said.text.trim() === '') return
    try {
      await this.patchMeta(said.id, { visibility: 'foreground', userFacing: true, surfaced: true })
      line.lastSaid = said.text
      this.emitFor(MAIN_CHAT, { type: 'chat_changed' })
    } catch {
      // The words stay in the data; a row that cannot be patched must not take the turn's end down.
    }
  }

  private async patchMeta(id: string, patch: Record<string, unknown>): Promise<void> {
    const row = await this.store.get('chat_item', id)
    if (row === null) return
    const meta = parseMeta(row.meta)
    for (const [key, value] of Object.entries(patch)) {
      if (value === '') delete meta[key]
      else meta[key] = value
    }
    await this.store.upsert('chat_item', { id: row.id, kind: row.kind, text: row.text, meta: JSON.stringify(meta) })
  }

  private async appendTurn(message: Msg, chat: string = MAIN_CHAT, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return
    const row = await this.store.upsert('turn', { thread: threadFor(chat), json: JSON.stringify(msgToJson(message)) })
    this.line(chat).lastTurnId = row.id
  }

  /** The last transcript message gained a note (it rode with the tool results): store it with them. */
  private async amendTurn(line: ChatLine, message: Msg, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return
    if (line.lastTurnId === '') {
      await this.appendTurn(message, line.chat, signal)
      return
    }
    await this.store.upsert('turn', { id: line.lastTurnId, thread: threadFor(line.chat), json: JSON.stringify(msgToJson(message)) })
  }

  private async loadHistory(chat: string = MAIN_CHAT): Promise<Msg[]> {
    const thread = threadFor(chat)
    // New Chat takes everything before the newest divider out of context. Nothing is deleted: the agent can still
    // find it with chats_search. Each chat has its own dividers. Only this thread's turns since then are read.
    const since = latestDividerAt(await listWhere(this.store, 'chat_item', { kind: 'notice', chat }))
    const rows = await listWhere(this.store, 'turn', { thread, since })
    const messages: Msg[] = []
    for (const row of rows) {
      if (row.thread !== thread) continue
      if (since > 0 && row.createdAt <= since) continue
      try {
        messages.push(msgFromJson(JSON.parse(row.json) as unknown))
      } catch {
        // A half-written row from an older version must not block the whole conversation.
      }
    }
    // Never start mid tool-exchange: the first message the model sees must be the user's.
    while (messages.length > 0) {
      const first = messages[0]
      if (first !== undefined && first.role === 'USER' && first.blocks.some((block) => block.t === 'text')) break
      messages.shift()
    }
    const fixed = repair(messages)
    trimFit(fixed)
    return fixed
  }

  // ---- questions and approvals ------------------------------------------------------------

  /**
   * A tool run for an agent on another device (docs/devices-protocol.md s11): its questions and approvals show here
   * in the main chat and the answer goes back; its browser work gets a tab of its own.
   */
  /** Remote free-text envelopes cannot establish who asked. Resolve the app's replicated command record. */
  async recordedDeviceToolContext(signal: AbortSignal, command: { id: string; tool: string; chatId: string }): Promise<ToolContext> {
    const row = await this.store.get('device_command', command.id)
    if (row === null || row.kind !== 'tool' || row.tool !== command.tool || row.chat !== command.chatId || (row.status !== 'queued' && row.status !== 'sent')) return this.deviceToolContext(signal)
    let request: RequestSource | undefined
    try {
      const source = parseRequestSource(JSON.parse(row.body ?? '{}'))
      if (source !== null) request = await requestById(this.store, source.id) ?? undefined
    } catch { /* Missing evidence never becomes user authorization. */ }
    return this.deviceToolContext(signal, { chatId: row.chat ?? MAIN_CHAT, owner: row.owner ?? '', ...(request === undefined ? {} : { request }) })
  }

  deviceToolContext(signal: AbortSignal, command?: { chatId: string; owner?: string; request?: RequestSource }): ToolContext {
    const chat = command?.chatId || MAIN_CHAT
    return { ...this.toolContext(signal, 'main', chat), ...this.deviceContext(chat, signal, command?.owner, command?.request), agentLabel: 'another device', owner: 'device', requestId: command?.request?.id ?? '' }
  }

  /**
   * The profile a routine runs in (3 Dec 2026, docs/routines-profile.md): the one kept on its row, the same field an
   * event routine's desk works in. General when it names none. When the one it names is not on this computer the run
   * still happens, in General, and says so in its result: a job never quietly runs without the accounts it needs.
   */
  private routineProfile(trigger: TriggerRow): { id: string; profile: AgentProfileInfo | null; gone: string; learnedNames: Record<string, string> } {
    const wanted = (trigger.profile ?? '').trim()
    const view = this.profilesView?.()
    const learnedNames = view?.learnedNames ?? {}
    // A caller with no profile list to read: the name it carries goes on to the profile gate, which decides.
    if (view === undefined) return { id: wanted, profile: null, gone: '', learnedNames }
    // No profile named: General, which holds none of the person's accounts, exactly as a desk or a helper in General.
    if (wanted === '') {
      const general = view.profiles.find((each) => each.general) ?? null
      return { id: general?.id ?? '', profile: general, gone: '', learnedNames }
    }
    const hit = view.profiles.find((each) => each.id === wanted) ?? view.profiles.find((each) => each.name.toLowerCase() === wanted.toLowerCase())
    if (hit === undefined) return { id: view.profiles.find((each) => each.general)?.id ?? '', profile: null, gone: wanted, learnedNames }
    if (hit.general) return { id: '', profile: null, gone: '', learnedNames }
    return { id: hit.id, profile: hit, gone: '', learnedNames }
  }

  private toolContext(signal: AbortSignal, role: 'main' | 'routine' = 'main', chat: string = MAIN_CHAT, run?: RoutineRunState, profile: string = ''): ToolContext {
    return {
      agentLabel: role === 'routine' ? 'routine' : 'main',
      // The profile the run works in (3 Dec 2026): its accounts, learned apps and browser sign-ins follow it, exactly
      // as a helper's and an event routine's desk do. Absent: General, which holds none of the person's accounts.
      ...(profile === '' ? {} : { profile }),
      // Each chat drives its own browser tab, as each helper does.
      owner: browserOwnerOf(role, chat),
      requestId: role === 'routine' ? '' : this.line(chat).requestId ?? '',
      ...(role === 'main' && chat !== MAIN_CHAT ? { chat } : {}),
      activity: async (text, meta) => {
        if (role === 'routine') {
          if (run !== undefined) this.routineStep(run, text)
          return ++this.activitySeq
        }
        const id = ++this.activitySeq
        const row = await this.store.upsert('chat_item', {
          kind: 'activity',
          text,
          meta: JSON.stringify({ ...(meta ?? {}), status: 'running', ...chatTag(chat), ...this.audienceOf(chat) }),
        })
        this.activityIds.set(id, row.id)
        this.emitFor(chat, { type: 'chat_changed' })
        return id
      },
      updateActivity: async (id, text, meta) => {
        if (role === 'routine') return
        const cid = this.activityIds.get(id)
        if (cid === undefined) return
        await this.store.upsert('chat_item', {
          id: cid,
          kind: 'activity',
          text,
          meta: JSON.stringify({ ...(meta ?? {}), status: 'done', ...chatTag(chat), ...this.audienceOf(chat) }),
        })
        this.emitFor(chat, { type: 'chat_changed' })
      },
      ask: (question, options, card, origin) =>
        role === 'routine'
          ? this.askInRoutine(run ?? null, question, options, origin)
          : this.ask(question, options, signal, chat, card, origin),
      approve: (summary, details, scope, origin) =>
        role === 'routine'
          ? this.approveInRoutine(run ?? null, summary, details, origin)
          : this.approve(summary, details, signal, scope, chat, origin),
      // A project chat's agent never rings him itself (8 Dec 2026): what it wants him told goes to the main agent.
      notify: (title, body) => (role === 'main' && chat !== MAIN_CHAT ? this.noteToMain(chat, title, body) : this.notePerson(title, body)),
      recordNote: (title, body) => this.recordNote(title, body),
      signal,
      ...this.placedShell(role, chat),
    }
  }

  private placedShell(role: 'main' | 'routine', chat: string): { shell?: 'always' | 'ask' | 'never' } {
    if (role !== 'main' || chat === MAIN_CHAT) return {}
    const shell = this.devices?.shellFor?.(chat)
    return shell === undefined ? {} : { shell }
  }

  private async ask(question: string, options: string[], signal: AbortSignal, chat: string = MAIN_CHAT, card?: JsonObject, origin?: ApprovalOrigin, actor?: { asker: Asker; key: string; request: RequestSource | undefined }): Promise<string | null> {
    const line = this.line(chat)
    const row = await this.store.upsert('chat_item', {
      kind: 'question',
      text: question,
      // `card`: how the window draws it, when it is more than a question (a project to confirm, tools/projects.ts).
      meta: JSON.stringify({ ...this.acts?.stamp({ kind: 'question', asker: actor?.asker ?? (chat === MAIN_CHAT ? 'main' : 'project'), askerKey: actor?.key ?? chat, request: (actor === undefined ? (line.requestId !== undefined ? await requestById(this.store, line.requestId) : await requestFor(this.store, chat)) : actor.request) ?? undefined, origin, summary: question, options }), ...(actor?.asker === 'helper' ? { helper: actor.key.slice(7) } : {}), options, answer: '', ...(card === undefined ? {} : { card }), ...chatTag(chat) }),
    })
    // Register the waiter before telling the UI: the person may answer the moment the card appears.
    const pending = new Promise<string | null>((resolve) => {
      let settled = false
      const finish = (answer: string | null): void => {
        if (settled) return
        settled = true
        this.askWaiters.delete(row.id)
        line.waitingOn.delete(row.id)
        signal.removeEventListener('abort', onAbort)
        resolve(answer)
      }
      const onAbort = (): void => finish(null)
      if (signal.aborted) {
        finish(null)
        return
      }
      this.askWaiters.set(row.id, finish)
      line.waitingOn.add(row.id)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    this.waiting.set(row.id, chat)
    this.emitFor(chat, { type: 'chat_changed' })
    if (isRoutedPending(row)) this.acts?.route(row.id)
    else this.emitFor(chat, { type: 'needs_you', itemId: row.id })
    if (!isRoutedPending(row)) this.sendCardNotification(row.id, 'Your agent has a question', clip(question, MAX_NOTIFICATION_CHARS))
    return pending
  }

  /** Post the card and stop the routine there; nobody is at the desk to answer mid-run. */
  private async askInRoutine(run: RoutineRunState | null, question: string, options: string[], origin?: ApprovalOrigin): Promise<string | null> {
    const row = await this.store.upsert('chat_item', {
      kind: 'question',
      text: question,
      meta: JSON.stringify({ ...this.acts?.stamp({ kind: 'question', asker: 'routine', askerKey: MAIN_CHAT, origin, summary: question, options }), options, answer: '' }),
    })
    if (run !== null) run.waiting = true
    this.waiting.set(row.id, MAIN_CHAT)
    this.emit({ type: 'chat_changed' })
    if (isRoutedPending(row)) this.acts?.route(row.id)
    else this.emit({ type: 'needs_you', itemId: row.id })
    if (!isRoutedPending(row)) this.sendCardNotification(row.id, 'Your agent has a question', clip(question, MAX_NOTIFICATION_CHARS))
    run?.controller.abort()
    return null
  }

  approveAuthenticatorEnrollment(summary: string, details: string, deviceId: string): Promise<boolean> {
    return this.approve(summary, details, AbortSignal.timeout(120_000), undefined, MAIN_CHAT, { tool: 'vault.totp.enrol', input: {} }, { asker: 'device', key: 'authenticator', request: undefined, enrolDevice: deviceId })
  }

  private async approve(
    summary: string,
    details: string | undefined,
    signal: AbortSignal,
    scope?: 'computer',
    chat: string = MAIN_CHAT,
    origin?: ApprovalOrigin,
    actor?: { asker: Asker; key: string; request: RequestSource | undefined; enrolDevice?: string },
  ): Promise<boolean> {
    const line = this.line(chat)
    const row = await this.store.upsert('chat_item', {
      kind: 'approval',
      text: summary,
      meta: JSON.stringify({ ...this.acts?.stamp({ kind: 'approval', asker: actor?.asker ?? (chat === MAIN_CHAT ? 'main' : 'project'), askerKey: actor?.key ?? chat, request: (actor === undefined ? (line.requestId !== undefined ? await requestById(this.store, line.requestId) : await requestFor(this.store, chat)) : actor.request) ?? undefined, origin, summary, details }), ...(actor?.asker === 'helper' ? { helper: actor.key.slice(7) } : {}), ...(actor?.enrolDevice ? { authenticatorEnrolDevice: actor.enrolDevice } : {}), summary, details: details ?? '', decision: '', ...(scope === undefined ? {} : { scope }), ...chatTag(chat) }),
    })
    // Register the waiter before telling the UI, so an instant decision finds it.
    const pending = new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (approved: boolean): void => {
        if (settled) return
        settled = true
        this.decisionWaiters.delete(row.id)
        line.waitingOn.delete(row.id)
        line.approving.delete(row.id)
        signal.removeEventListener('abort', onAbort)
        resolve(approved)
      }
      const onAbort = (): void => finish(false)
      if (signal.aborted) {
        finish(false)
        return
      }
      this.decisionWaiters.set(row.id, finish)
      line.waitingOn.add(row.id)
      line.approving.add(row.id)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    this.waiting.set(row.id, chat)
    this.emitFor(chat, { type: 'chat_changed' })
    if (isRoutedPending(row)) this.acts?.route(row.id)
    else this.emitFor(chat, { type: 'needs_you', itemId: row.id })
    if (!isRoutedPending(row)) this.sendCardNotification(row.id, 'Approve?', clip(summary, MAX_NOTIFICATION_CHARS))
    return pending
  }

  /** Post the approval card and stop the routine there; it never decides for the person. */
  private async approveInRoutine(run: RoutineRunState | null, summary: string, details: string | undefined, origin?: ApprovalOrigin): Promise<boolean> {
    const row = await this.store.upsert('chat_item', {
      kind: 'approval',
      text: summary,
      meta: JSON.stringify({ ...this.acts?.stamp({ kind: 'approval', asker: 'routine', askerKey: MAIN_CHAT, origin, summary, details }), summary, details: details ?? '', decision: '' }),
    })
    if (run !== null) run.waiting = true
    this.waiting.set(row.id, MAIN_CHAT)
    this.emit({ type: 'chat_changed' })
    if (isRoutedPending(row)) this.acts?.route(row.id)
    else this.emit({ type: 'needs_you', itemId: row.id })
    if (!isRoutedPending(row)) this.sendCardNotification(row.id, 'Approve?', clip(summary, MAX_NOTIFICATION_CHARS))
    run?.controller.abort()
    return false
  }

  /**
   * A note to the person: the words go into the main chat as an agent row, then a notification rings (7 Dec 2026).
   * Ayanda's phone got a reply as a notification that was nowhere in his chat, because a notification was the only
   * copy of it and a notification is not the conversation. Every device hears the row, so the chat is the record.
   */
  private async notePerson(title: string, body: string): Promise<void> {
    await this.recordNote(title, body)
    this.sendNotification(title, body, false)
  }

  /**
   * A project agent asked to notify him. Only the main agent talks to him (8 Dec 2026, Ayanda: project agents work in
   * the background and report to the main agent): the note goes to the main agent as a background message from that
   * project, and the main agent decides whether it matters to him. Never throws.
   */
  private async noteToMain(chat: string, title: string, body: string): Promise<void> {
    const words = noteText(title, body)
    if (words === '') return
    try {
      const project = (await this.store.list('project')).find((each) => each.chats.includes(chat))
      const via: ChatVia = { from: 'project', name: project?.name ?? 'A project', chat }
      await this.deliver(`It asked for the user to be notified: ${words}`, MAIN_CHAT, via, 'background')
    } catch {
      // A note that cannot be passed on must not take the project's run down.
    }
  }

  /**
   * The same note as a chat row, written once. A turn that already said these words keeps the one row it has (a
   * finished reply followed by notify_user with the same text is not two messages). Never throws: a row that cannot
   * be written must not take the run or the notification down with it.
   */
  async recordNote(title: string, body: string): Promise<void> {
    const words = noteText(title, body)
    if (words === '') return
    try {
      const [newest] = await listWhere(this.store, 'chat_item', { chat: MAIN_CHAT, kind: 'agent', newestFirst: true, limit: 1 })
      const now = this.now()
      if (newest !== undefined && newest.text.trim() === words && now - newest.createdAt < NOTE_ROW_DEDUPE_MS) return
      await this.store.upsert('chat_item', {
        kind: 'agent',
        text: words,
        meta: JSON.stringify({ ...chatTag(MAIN_CHAT), visibility: 'foreground', notify: true }),
      })
      this.emitFor(MAIN_CHAT, { type: 'chat_changed' })
    } catch {
      // Nothing to do: the notification itself still goes out.
    }
  }

  private sendNotification(title: string, body: string, onlyWhenUnfocused: boolean): void {
    if (!this.settings.get().notifications) return
    if (onlyWhenUnfocused && this.isFocused()) return
    try {
      this.notify(title, body)
    } catch {
      // A notification failing must never take a run down with it.
    }
  }

  /**
   * A chat's turn finished with something to say and the window is not in front of the person: one notification for
   * that chat, carrying the reply itself. Nothing for a turn that only drew a card or only ran code, and nothing
   * while a card in that chat is already waiting on the person: the card's own notification says it.
   */
  private announceReply(chat: string): void {
    if (this.disposing || this.isFocused()) return
    // A project chat's turn that answered the main agent (or the app's task check) is background work: only a turn
    // answering him rings (8 Dec 2026). The main chat's own replies to other agents never reach lastSaid.
    if (chat !== MAIN_CHAT && this.line(chat).replyVisibility === 'background') return
    const body = replyText(this.line(chat).lastSaid)
    if (body === '') return
    for (const waitingIn of this.waiting.values()) if (waitingIn === chat) return
    try {
      this.notifyReply(chat, body)
    } catch {
      // A notification failing must never take a turn down with it.
    }
  }

  /** A card notification carries its id, so clicking it can open the card. */
  private sendCardNotification(itemId: string, title: string, body: string): void {
    if (!this.settings.get().notifications) return
    if (this.isFocused()) return
    try {
      this.notifyCard(itemId, title, body)
    } catch {
      // A notification failing must never take a run down with it.
    }
  }
}

/** What is really known about this turn's model and pictures, so a refusal is worded from data, not a guess. */
export interface ImageFacts {
  /** The provider's catalogue (or a learned refusal) says this model takes no images. */
  modelTakesNoImages?: boolean
}

/** Plain words for the chat when a provider call fails. Ported from friendlyError in AgentRuntime.kt. */
export function friendlyError(error: unknown, imageFacts?: ImageFacts): string {
  if (error instanceof ProviderException) {
    if (error.status === 401) return 'Your API key was rejected. Check it in Settings.'
    if (error.status === 429) {
      return 'The AI provider says we are sending too much right now (rate limit or out of credit). Try again shortly.'
    }
    // A provider that took too long says so (a helper's creator reads this as the reason it ended).
    if (error.status === 0 && /did not answer within/i.test(error.message)) return error.message
    if (error.status === 0) return 'I could not reach the AI provider. Check your connection.'
    // A real "this model does not do pictures": named only when the provider says so or its own catalogue does
    // (never because one answer happened to contain the word image).
    if (
      (error.status === 400 && imageFacts?.modelTakesNoImages === true && /image/i.test(error.message)) ||
      isUnsupportedImageRefusal(error)
    ) {
      return 'This model takes no pictures. I can switch this chat to one that does, or you can send the text.'
    }
    // A gateway that refused to ROUTE a picture says nothing about the model (OpenCode Go picks an engine from the
    // session id, and one engine has no image input): the turn retried on a fresh session and switched, so say what
    // really happened instead of blaming the model.
    if (isImageRoutingRefusal(error)) {
      return 'Your AI provider refused to route that picture (its gateway says image input is not available on this engine). Nothing was lost: try again, or set another model for this chat.'
    }
    return `Something went wrong: ${clip(error.message, 240)}`
  }
  const message = error instanceof Error ? error.message : String(error)
  return `Something went wrong: ${clip(message, 240)}`
}

/** What the activity row says while a tool runs. Kept in one switch so every row reads the same. */
export function describeCall(call: ToolCallBlock): string {
  // Commands, code and files: what was run, with any secret in it redacted.
  const run = describeRun(call)
  if (run !== null) return run
  const input = call.input
  const title = stringField(input['title']) || stringField(input['summary'])
  switch (call.name) {
    case 'now':
      return 'Checked the time'
    case 'memory_search': {
      const query = stringField(input['query'])
      return query === '' ? 'Searched memory' : `Searched memory for "${clip(query, 80)}"`
    }
    case 'memory_get':
      return 'Read a memory page'
    case 'memory_save':
      return title === '' ? 'Updated memory' : `Remembered: ${clip(title, 80)}`
    case 'memory_update':
      return 'Updated memory'
    case 'chats_search': {
      const query = stringField(input['query'])
      return query === '' ? 'Searched earlier chats' : `Searched earlier chats for "${clip(query, 80)}"`
    }
    case 'chat_read':
      return 'Read an earlier chat'
    case 'task_add':
      return title === '' ? 'Added a task' : `Added a task: ${clip(title, 80)}`
    case 'task_list':
      return 'Checked tasks'
    case 'task_update':
      return 'Updated a task'
    case 'goal_create':
      return title === '' ? 'Started a goal' : `New goal: ${clip(title, 80)}`
    case 'ask_user':
      return 'Waiting for you'
    case 'request_approval':
      return 'Waiting for your approval'
    case 'notify_user':
      return 'Sent a notification'
    case 'web_fetch':
      return `Read ${hostOf(stringField(input['url']))}`
    case 'report':
      return title === '' ? 'Wrote a report' : `Wrote a report: ${clip(title, 80)}`
    case 'routine_create':
      return title === '' ? 'Created a routine' : `New routine: ${clip(title, 80)}`
    case 'routine_list':
      return 'Checked routines'
    case 'routine_update':
      return 'Changed a routine'
    case 'routine_delete':
      return 'Deleted a routine'
    case 'prompt_rules': {
      const action = stringField(input['action'])
      if (action === 'add') return 'Added a standing instruction'
      if (action === 'edit') return 'Changed a standing instruction'
      if (action === 'remove') return 'Removed a standing instruction'
      return 'Checked standing instructions'
    }
    case 'browser_close':
      return input['all'] === true ? 'Closed my browser tabs' : 'Closed a browser tab'
    case 'run_script':
      return input['background'] === true ? 'Started a script in the background' : 'Ran a script'
    case 'run_script_result':
      return 'Checked a background script'
    default:
      return call.name.replace(/_/g, ' ')
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname || 'a page'
  } catch {
    return 'a page'
  }
}

/** Why a card closed itself, for the person pressing it after the fact (shared/stale-card.ts writes it). */
function closedWhyOf(row: { meta?: unknown }): string {
  const meta = parseMeta(typeof row.meta === 'string' ? row.meta : '{}')
  const why = typeof meta['closedWhy'] === 'string' ? meta['closedWhy'].trim() : ''
  const reason = typeof meta['closedReason'] === 'string' ? meta['closedReason'].trim() : ''
  return why !== '' ? why : reason
}

function parseMeta(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function isSet(value: unknown): boolean {
  return typeof value === 'string' && value !== ''
}

/** What the store tells a listener (main/db.ts StoreChange), as far as the runner reads it. */
interface CardChange {
  entity: string
  row?: unknown
  id?: string
  deleted?: boolean
  reset?: boolean
}

/**
 * A question nobody has answered or an approval nobody has decided: the one rule for "waiting for you", the same as
 * the window's (renderer/lib/cards.ts isOpenCard), so the rail, Needs you, the tray and the phone always agree.
 */
export function isOpenCardRow(row: { kind: string; meta: string }): boolean {
  return needsHim(row)
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** A tool's name as a step line on a routine's card: "mcp__agent__web_fetch" reads "Using web fetch". */
export function toolStepLabel(name: string): string {
  const bare = name.replace(/^mcp__[^_]+__/, '').replace(/[_-]+/g, ' ').trim()
  return bare === '' ? 'Working' : `Using ${bare.charAt(0).toLowerCase()}${bare.slice(1)}`
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`
}

/**
 * The main agent's way to say nothing to him when a report from another agent holds nothing for him: its whole reply
 * is the word QUIET (any case, with or without brackets or a full stop). A reply that only starts with it is words.
 */
export const QUIET_REPLY = 'QUIET'
/** The file name his voice message plays from (VoiceService.noteAudio), or null for a take id that cannot be one. */
export function voiceFileOf(take: string): string | null {
  return /^[\w-]{1,64}$/.test(take) ? `take-${take}.wav` : null
}

export function isQuietReply(text: string): boolean {
  const t = text.trim()
  if (/^[\[(]?\s*quiet\s*[\])]?[.!]?$/i.test(t)) return true
  // The same thing in words (9 Dec 2026: "Nothing new for you." twice in his chat, each one a notification): a short
  // "nothing for you" with no question and nothing after it that he needs.
  return t.length <= 90 && !t.includes('?') &&
    /^(nothing (new |else |more |here |needed )?(for you|from you|to report|to tell you|needs you)|no news for you|nothing new)( (here|right now|for now|yet|today|tonight))?[.!]?$/i.test(t)
}

/** How long the same words count as the note already in the chat (a reply and its notify_user, one message). */
export const NOTE_ROW_DEDUPE_MS = 120_000

/** A notification's words as one chat message: its title, then its body. Empty when the agent gave neither. */
export function noteText(title: string, body: string): string {
  const head = title.trim()
  const rest = body.trim()
  if (head === '') return rest
  if (rest === '' || rest === head) return head
  return `${head}\n\n${rest}`
}
