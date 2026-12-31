/**
 * "Give to a helper": what a tap of his on a message of his does here (31 Dec 2026).
 *
 * - Only the message's id comes in. His words and files are read from the row, so nothing can be added on the way, and
 *   a row that is not his own is refused.
 * - The id he sends is the helper's id, so the same tap sent again (a lost answer, a phone that was offline) finds the
 *   helper already there.
 * - The model is one of the helper models set up in his Settings. One that cannot run is never swapped for another: the
 *   answer says `choose`, and he picks.
 * - His default model and the order he last used them are `pref` rows, so every device of his agrees.
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

import { accountById, attachmentKind, mainRosterOf, rosterName, type AiPick, type AiRosterEntry, type Attachment, type ChatItem, type GiveChoices, type GiveModel, type GiveResult, type Settings } from '@agent/core'

import { GIVE_ID, REPLY_ID, isGiven, toHelperOf } from '../../shared/give'
import { isOwnMessage } from '../../shared/sender'
import { prepareMessage } from './attachment-text'
import { brainFor, isBrain, rosterFor, type BrainDeps } from './brains'
import { chatOf, chatTag, parseMeta } from './chat-lines'
import type { DataStore } from './data'
import { SEND_CLOCK_DISAGREE_MS, SEND_MAX_AGE_MS, SEND_SETTLE_MS, sendScope } from './send-once'

const DEFAULT_PREF = 'give-default'
const RECENT_PREF = 'give-recent'
const RECENT_KEPT = 20
const EMPTY_HEAD = 'I attached some files.\n\n'

export interface GivenStart {
  id: string
  source: ChatItem
  chat: string
  /** His words, and his files the way a chat hands them to its agent. */
  brief: string
  images: string[]
  hasFiles: boolean
  pick: AiPick
}

/** What the helper manager does for a given message; everything else about a helper is the manager's as always. */
export interface GiveHost {
  startGiven(start: GivenStart): Promise<string>
  /** His words to a helper he started: into its run, or back to work with them. '' when it has them, else why not. */
  tellGiven(id: string, text: string, replyId: string): Promise<string>
}

export interface GiveDeps extends GiveHost {
  store: DataStore
  brains(): BrainDeps
  /** Refresh the accepting brain's job lease before replaying a tap on this one. */
  seenJob?(messageId: string): Promise<boolean>
  /** The plan accounts that are signed in on this computer; null when that cannot be told. */
  signedIn(settings: Settings): Promise<ReadonlySet<string> | null>
  allowFiles?(paths: string[]): void
  attachmentRoots?(source: ChatItem): string[] | undefined
  now(): number
  settleMs?: number
}

/** One frame from a window or a phone: the same id lands once (runtime/send-once.ts has the same rules for chat.send). */
export interface GiveCall {
  id: string
  sentAt?: unknown
  fresh?: boolean
  isOpen?: (() => boolean) | undefined
}

function samePick(a: AiPick, b: AiPick): boolean {
  return a.account === b.account && a.model === b.model
}

function pickOf(value: unknown): AiPick | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  return typeof raw['account'] === 'string' && raw['account'] !== '' && typeof raw['model'] === 'string' ? { account: raw['account'], model: raw['model'] } : null
}

export class GiveDesk {
  private readonly going = new Map<string, Promise<GiveResult>>()

  constructor(private readonly deps: GiveDeps) {}

  // ---- the models ----

  /** Every helper model in his Settings, and the chat's own project's; the ones he used last first. */
  async choices(chat: string): Promise<GiveChoices> {
    const brains = this.deps.brains()
    const settings = brains.settings.get()
    const entries: AiRosterEntry[] = []
    for (const entry of [...mainRosterOf(settings), ...(await rosterFor(brains, chat))]) {
      if (!entries.some((each) => samePick(each, entry))) entries.push(entry)
    }
    const signedIn = await this.deps.signedIn(settings).catch(() => null)
    const models = entries.map((entry): GiveModel => ({ account: entry.account, model: entry.model, name: rosterName(settings, entry), ...this.canRun(brains, entry, signedIn) }))
    const recent = await this.recent()
    const at = (model: GiveModel): number => {
      const index = recent.findIndex((each) => samePick(each, model))
      return index < 0 ? RECENT_KEPT : index
    }
    models.sort((a, b) => at(a) - at(b))
    const kept = await this.kept(DEFAULT_PREF)
    const wanted = pickOf(kept)
    if (wanted === null) return { models, default: null, lost: '' }
    if (models.some((each) => each.ready && samePick(each, wanted))) return { models, default: wanted, lost: '' }
    const named = accountById(settings, wanted.account) === null ? (kept as { name?: unknown }).name : rosterName(settings, wanted)
    return { models, default: null, lost: typeof named === 'string' && named !== '' ? named : 'Your default model' }
  }

  private canRun(brains: BrainDeps, pick: AiPick, signedIn: ReadonlySet<string> | null): { ready: boolean; why: string } {
    const brain = brainFor(brains, pick)
    if (!isBrain(brain)) return { ready: false, why: brain.message }
    if (brain.kind === 'plan' && signedIn !== null && !signedIn.has(pick.account)) return { ready: false, why: `${brain.account.label} is signed out. Sign in again in Settings.` }
    return { ready: true, why: '' }
  }

  async setDefault(pick: AiPick | null, chat: string): Promise<GiveChoices> {
    if (pick === null) await this.keep(DEFAULT_PREF, null)
    else {
      const model = (await this.choices(chat)).models.find((each) => samePick(each, pick))
      if (model === undefined) throw new Error('That is not one of your helper models.')
      if (!model.ready) throw new Error(model.why)
      await this.keep(DEFAULT_PREF, { account: model.account, model: model.model, name: model.name })
    }
    return this.choices(chat)
  }

  private async kept(id: string): Promise<unknown> {
    try {
      return JSON.parse((await this.deps.store.get('pref', id))?.value ?? 'null') as unknown
    } catch {
      return null
    }
  }

  private async keep(id: string, value: unknown): Promise<void> {
    await this.deps.store.upsert('pref', { id, value: JSON.stringify(value), updatedAt: this.deps.now() })
  }

  private async recent(): Promise<AiPick[]> {
    const list = await this.kept(RECENT_PREF)
    return Array.isArray(list) ? list.map(pickOf).filter((each): each is AiPick => each !== null) : []
  }

  // ---- once ----

  private async once(call: GiveCall, exists: () => Promise<boolean>, run: () => Promise<GiveResult>): Promise<GiveResult> {
    const received = this.deps.now()
    await new Promise((resolve) => setTimeout(resolve, this.deps.settleMs ?? SEND_SETTLE_MS))
    if (call.isOpen?.() === false) throw new Error('The caller has gone.')
    const same = this.going.get(call.id)
    if (same !== undefined) return { ...(await same), duplicate: true }
    const work = (async (): Promise<GiveResult> => {
      if (await exists()) return { accepted: true, duplicate: true }
      if (call.fresh !== true && typeof call.sentAt === 'number') {
        const age = received - call.sentAt
        if (age > SEND_MAX_AGE_MS && age <= SEND_CLOCK_DISAGREE_MS) return { accepted: false, stale: true }
      }
      // Whatever send this frame came in with is not the helper's: its rows and lease are its own.
      return sendScope.exit(run)
    })()
    this.going.set(call.id, work)
    try {
      return await work
    } finally {
      this.going.delete(call.id)
    }
  }

  // ---- giving ----

  async give(call: GiveCall, source: string, pick: AiPick): Promise<GiveResult> {
    if (!GIVE_ID.test(call.id)) throw new Error('A bad give id.')
    return this.once(call, async () => {
      if ((await this.deps.store.get('chat_item', call.id)) !== null) return true
      if (await this.deps.seenJob?.(call.id)) return true
      // Catch-up also brings cards whose helpers are queued and have not started their lease yet.
      return (await this.deps.store.get('chat_item', call.id)) !== null
    }, () => this.start(call, source, pick))
  }

  private async start(call: GiveCall, source: string, pick: AiPick): Promise<GiveResult> {
    const row = await this.deps.store.get('chat_item', source)
    if (row === null) return { accepted: false, wait: true, message: 'That message has not reached this computer yet.' }
    const meta = parseMeta(row.meta)
    if (!isOwnMessage(row) && toHelperOf(meta) === null) throw new Error('Only a message you wrote can be given to a helper.')
    const dictation = meta['dictation'] as { id?: unknown; pending?: unknown } | undefined
    if (dictation?.pending === true) return { accepted: false, wait: true, message: 'That message is still being written down.' }
    const chat = chatOf(row)
    const model = (await this.choices(chat)).models.find((each) => samePick(each, pick))
    if (model === undefined) return { accepted: false, choose: true, message: 'That model is no longer in your Settings. Pick another.' }
    if (!model.ready) return { accepted: false, choose: true, message: model.why }
    const files = Array.isArray(meta['attachments']) ? (meta['attachments'] as Attachment[]) : []
    if (typeof dictation?.id === 'string' && !files.some((file) => file.name === `Recording ${dictation.id}.wav` && file.mime === 'audio/wav')) {
      return { accepted: false, wait: true, message: 'The recording is still being attached to that message.' }
    }
    if (row.text.trim() === '' && files.length === 0) throw new Error('That message is empty.')
    const paths = files.map((file) => file.path).filter((path) => typeof path === 'string' && path !== '')
    const roots = this.deps.attachmentRoots?.(row)
    const here = paths.filter((path) => localAttachment(path, roots))
    if (here.length !== files.length) return { accepted: false, wait: true, message: 'An attachment is not available on this computer yet.' }
    const prepared = await prepareMessage(row.text, files)
    if (call.isOpen?.() === false) throw new Error('The caller has gone.')
    if (here.length > 0) this.deps.allowFiles?.(here)
    await this.deps.startGiven({
      id: call.id,
      source: row,
      chat,
      // A message that is only files says nothing he did not say.
      brief: row.text.trim() === '' && prepared.text.startsWith(EMPTY_HEAD) ? prepared.text.slice(EMPTY_HEAD.length) : prepared.text,
      images: files.filter((file) => here.includes(file.path) && attachmentKind(file.name, file.mime) === 'image').map((file) => file.path),
      hasFiles: files.length > 0,
      pick: { account: model.account, model: model.model },
    })
    const used = await this.recent()
    await this.keep(RECENT_PREF, [{ account: model.account, model: model.model }, ...used.filter((each) => !samePick(each, model))].slice(0, RECENT_KEPT)).catch(() => undefined)
    return { accepted: true }
  }

  // ---- his reply ----

  async reply(call: GiveCall, helper: string, text: string): Promise<GiveResult> {
    if (!REPLY_ID.test(call.id)) throw new Error('A bad reply id.')
    const words = text.trim()
    if (words === '') throw new Error('The reply is empty.')
    return this.once(call, async () => (await this.deps.store.get('chat_item', call.id)) !== null, async () => {
      const row = await this.deps.store.get('chat_item', helper)
      const meta = row === null ? {} : parseMeta(row.meta)
      if (row === null || row.kind !== 'helper') return { accepted: false, wait: true, message: 'That helper has not reached this computer yet.' }
      if (!isGiven(meta)) throw new Error('Only a helper you started yourself can be answered here.')
      // The helper's card keeps the message by its id before the chat shows it: cut off in between, a second try of the
      // same reply finds it there and only writes the row.
      const previous = Array.isArray(meta['steers'])
        ? (meta['steers'] as Array<{ id?: unknown; state?: unknown; reason?: unknown }>).find((each) => each.id === call.id)
        : undefined
      const why = previous === undefined
        ? await this.deps.tellGiven(helper, words, call.id)
        : previous.state === 'not_delivered'
          ? typeof previous.reason === 'string' ? previous.reason : 'It could not be reached.'
          : ''
      if (why !== '') throw new Error(why)
      const name = typeof meta['label'] === 'string' ? meta['label'] : 'Helper'
      const chat = typeof meta['chat'] === 'string' && meta['chat'] !== '' ? meta['chat'] : undefined
      await this.deps.store.upsert('chat_item', { id: call.id, kind: 'notice', text: words, meta: JSON.stringify({ ...(chat === undefined ? {} : chatTag(chat)), visibility: 'foreground', toHelper: { id: helper, name } }) })
      return { accepted: true }
    })
  }
}

function localAttachment(path: string, roots: string[] | undefined): boolean {
  if (!isAbsolute(path)) return false
  try {
    const target = realpathSync(path)
    if (roots !== undefined && !roots.some((root) => {
      const within = relative(root, target)
      return within !== '' && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within)
    })) return false
    return statSync(target).isFile()
  } catch {
    return false
  }
}
