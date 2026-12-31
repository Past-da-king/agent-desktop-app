/**
 * "Send to another chat" (31 Dec 2026): one of his own messages, word for word and with its files, sent by his click to
 * a chat he picks. The rules only, the same ones the phones have (phone remote/SendToChat.kt, iPhone SendToChat.swift).
 * The send itself is the ordinary one (chat.sendOnce), so this is no new road to an agent, and no agent tool reaches it.
 */
import { EARLIER_CHATS_PROJECT, MAIN_CHAT, type Attachment, type ChatItem, type ProjectRow } from '@agent/core'

import { isBackgroundRow, isOwnMessage } from '../../shared/sender'
import { attachmentsFromMeta } from './files'
import { metaOf } from './meta'
import { newProjectChatId } from './projects'

export type CopyState = 'waiting' | 'sent' | 'failed'

/** One message he sent on, as the quiet line under the original reads it. Kept on this computer only, without its words. */
export interface SentCopy {
  /** The send id: the copy is kept as `send-<id>`, so it can only ever land once. */
  id: string
  /** The original row. */
  source: string
  chat: string
  /** '' for the main chat. */
  project: string
  name: string
  at: number
  state: CopyState
  why: string
}

/** A chat he can send to. */
export interface SendTarget {
  /** '' for the main chat. */
  project: string
  chat: string
  name: string
  /** The project's other chats, newest first. */
  others: string[]
  /** The project has no chat yet: this one is made when the message goes. */
  fresh: boolean
}

export const KEPT = 300
/** A second click this soon after a send is a double click, not a second wish. */
const DOUBLE_CLICK_MS = 5_000
/** The words of a voice note that could not be written down (main/dictation/failure.ts): not his, so never sent on. */
const UNHEARD = '[voice note, not transcribed]'

/** His own words: never a row another agent, a call or the app wrote. */
export function isSendable(item: ChatItem): boolean {
  if (!isOwnMessage(item) || isBackgroundRow(item)) return false
  const meta = metaOf(item)
  return meta['live'] === undefined && meta['call'] !== true
}

/** A dictated or voice message whose words are still being written down. */
export function isWritingDown(item: ChatItem): boolean {
  const dictation = metaOf(item)['dictation']
  return typeof dictation === 'object' && dictation !== null && (dictation as Record<string, unknown>)['pending'] === true
}

/** His exact words and files, or null when there is nothing to send. */
export function payloadOf(item: ChatItem): { text: string; attachments: Attachment[] } | null {
  if (!isSendable(item) || isWritingDown(item)) return null
  const raw = metaOf(item)['attachments']
  const lengths = new Map<string, number>()
  for (const each of Array.isArray(raw) ? raw : []) {
    const row = (each ?? {}) as Record<string, unknown>
    if (typeof row['path'] === 'string' && typeof row['durationMs'] === 'number') lengths.set(row['path'], row['durationMs'])
  }
  const attachments = attachmentsFromMeta(raw).map((file) => {
    const durationMs = lengths.get(file.path)
    return durationMs === undefined ? file : { ...file, durationMs }
  })
  if (attachments.length === 0 && (item.text.trim() === '' || item.text.startsWith(UNHEARD))) return null
  return { text: item.text, attachments }
}

/** A last-used entry is `project:chat`, or '' for the main chat. */
function used(entry: string): { project: string; chat: string } {
  const at = entry.lastIndexOf(':')
  return at < 0 ? { project: entry, chat: '' } : { project: entry.slice(0, at), chat: entry.slice(at + 1) }
}

export function rememberTarget(target: SendTarget, recent: readonly string[]): string[] {
  const entry = target.project === '' ? '' : `${target.project}:${target.chat}`
  return [entry, ...recent.filter((each) => used(each).project !== target.project)].slice(0, 12)
}

function targetOf(project: ProjectRow, source: string, preferred: string): SendTarget | null {
  if (project.hidden || project.id === EARLIER_CHATS_PROJECT || project.name.trim() === '') return null
  const base = { project: project.id, name: project.name }
  if (project.chats.length === 0) return { ...base, chat: newProjectChatId(), others: [], fresh: true }
  const open = project.chats.filter((chat) => chat !== source).reverse()
  const chat = open.includes(preferred) ? preferred : open[0]
  return chat === undefined ? null : { ...base, chat, others: open.filter((each) => each !== chat), fresh: false }
}

/** Every chat he can send to: the ones he used last first, then the main chat, then his projects. */
export function sendTargets(projects: readonly ProjectRow[], mainName: string, source: string, recent: readonly string[]): SendTarget[] {
  const last = recent.map(used)
  const list: SendTarget[] = source === MAIN_CHAT ? [] : [{ project: '', chat: MAIN_CHAT, name: mainName, others: [], fresh: false }]
  for (const project of projects) {
    const target = targetOf(project, source, last.find((each) => each.project === project.id)?.chat ?? '')
    if (target !== null) list.push(target)
  }
  const first = last.flatMap((each) => list.find((target) => target.project === each.project) ?? [])
  return [...first, ...list.filter((target) => !first.includes(target))]
}

/** The one-click choice: the chat picked in Settings, else the one he used last. Null until there is one. */
export function directTarget(targets: readonly SendTarget[], recent: readonly string[], setting: string): SendTarget | null {
  const wanted = [...(setting === 'last' || setting === 'off' ? [] : [setting === MAIN_CHAT ? '' : setting]), ...recent.map((each) => used(each).project)]
  for (const project of wanted) {
    const target = targets.find((each) => each.project === project)
    if (target !== undefined) return target
  }
  return null
}

/**
 * The message the one-click button sits under: his newest one, once an answer is under it and the turn has ended. What
 * the answer says plays no part.
 */
export function buttonRow(rows: readonly ChatItem[], working: boolean): string | null {
  if (working) return null
  for (let at = rows.length - 1, answered = false; at >= 0; at -= 1) {
    const row = rows[at] as ChatItem
    if (isSendable(row)) return answered ? row.id : null
    if ((row.kind === 'agent' || row.kind === 'report' || row.kind === 'voice_note') && !isBackgroundRow(row)) answered = true
  }
  return null
}

/** False for a double click: the same message is on its way to that chat, or has just got there. */
export function maySend(copies: readonly SentCopy[], source: string, chat: string, now: number): boolean {
  return !copies.some((copy) => copy.source === source && copy.chat === chat && (copy.state === 'waiting' || (copy.state === 'sent' && now - copy.at < DOUBLE_CLICK_MS)))
}

/** How long the project list may be behind a first chat that was just made for one. */
const NEW_CHAT_MS = 60_000

/**
 * The chat to send to as he picks it. A project without chats gets its first one from the first message sent there: a
 * second message sent before the list shows it goes to that same chat, not to another new one.
 */
export function settledTarget(target: SendTarget, copies: readonly SentCopy[], now: number): SendTarget {
  if (!target.fresh) return target
  const first = copies.filter((copy) => copy.project === target.project && (copy.state === 'waiting' || (copy.state === 'sent' && now - copy.at < NEW_CHAT_MS))).at(-1)
  return first === undefined ? target : { ...target, chat: first.chat }
}

/** Looked up again as it goes: a chat can be deleted after he picked it. A hidden project still has its chats. */
export function placeOf(copy: Pick<SentCopy, 'chat' | 'project'>, project: ProjectRow | null): 'ready' | 'create' | 'gone' {
  if (copy.chat === MAIN_CHAT) return 'ready'
  if (project === null) return 'gone'
  return project.chats.includes(copy.chat) ? 'ready' : project.chats.length === 0 ? 'create' : 'gone'
}
