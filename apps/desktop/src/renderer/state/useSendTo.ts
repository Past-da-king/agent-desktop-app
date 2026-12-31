/**
 * What he sent on to other chats from this computer, and which chats he used last (lib/send-to.ts has the rules). Kept
 * on this device only: nothing about a copy is written into the chat it came from, so that chat's agent never reads it.
 */
import type { ChatItem } from '@agent/core'
import { create } from 'zustand'

import { agent } from '../bridge'
import { KEPT, maySend, payloadOf, placeOf, rememberTarget, settledTarget, type SendTarget, type SentCopy } from '../lib/send-to'

export const SEND_TO_KEY = 'agent.sendTo'
export const CHAT_GONE = 'That chat is gone.'
const CLOSED = 'The app closed before it went.'
/** A copy the window closed on is sent again when he sees it, but only while it is still what he just did. */
const RESUME_MS = 10 * 60_000

interface Kept {
  copies: SentCopy[]
  recent: string[]
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/** A stored copy, or null for anything that is not one. */
function copyFrom(value: unknown, now: number): SentCopy | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Record<string, unknown>
  const text = (key: string): string => (typeof row[key] === 'string' ? row[key] : '')
  if (text('id') === '' || text('source') === '' || text('chat') === '') return null
  const at = typeof row['at'] === 'number' ? row['at'] : 0
  const kept = row['state'] === 'sent' ? 'sent' : row['state'] === 'waiting' && now - at < RESUME_MS ? 'waiting' : 'failed'
  const why = row['state'] === 'waiting' && kept === 'failed' ? CLOSED : text('why')
  return { id: text('id'), source: text('source'), chat: text('chat'), project: text('project'), name: text('name'), at, state: kept, why }
}

export function readSendTo(store: Pick<Storage, 'getItem'> | null, now: number): Kept {
  try {
    const parsed = JSON.parse(store?.getItem(SEND_TO_KEY) ?? '{}') as { copies?: unknown; recent?: unknown }
    return {
      copies: (Array.isArray(parsed.copies) ? parsed.copies : []).flatMap((each) => copyFrom(each, now) ?? []),
      recent: (Array.isArray(parsed.recent) ? parsed.recent : []).filter((each): each is string => typeof each === 'string').slice(0, 12),
    }
  } catch {
    return { copies: [], recent: [] }
  }
}

interface SendToState extends Kept {
  /** He picked a chat for this message. A double click sends once. */
  send: (item: ChatItem, target: SendTarget) => Promise<void>
  /** Again, with the same id: one that did land is not sent twice. */
  retry: (item: ChatItem, id: string) => Promise<void>
}

/** Copies being sent right now, so nothing starts one twice. */
const going = new Set<string>()

export const useSendTo = create<SendToState>((set, get) => {
  const keep = (next: Partial<Kept>): void => {
    set(next)
    const { copies, recent } = get()
    try {
      storage()?.setItem(SEND_TO_KEY, JSON.stringify({ copies, recent }))
    } catch {
      // Storage refused: the lines last until the window closes.
    }
  }
  const change = (id: string, next: Partial<SentCopy>): void => keep({ copies: get().copies.map((copy) => (copy.id === id ? { ...copy, ...next } : copy)) })

  const deliver = async (item: ChatItem, copy: SentCopy): Promise<void> => {
    if (going.has(copy.id)) return
    going.add(copy.id)
    try {
      const message = payloadOf(item)
      if (message === null) throw new Error('There is nothing to send.')
      const project = copy.project === '' ? null : await agent.data.get('project', copy.project)
      const place = placeOf(copy, project)
      if (place === 'gone') throw new Error(CHAT_GONE)
      if (place === 'create') await agent.data.upsert('project', { id: copy.project, chats: [copy.chat] })
      const input = { sendId: copy.id, sentAt: Date.now(), text: message.text, chat: copy.chat, attachments: message.attachments }
      let result = await agent.chat.sendOnce(input)
      if (result.stale === true) result = await agent.chat.sendOnce({ ...input, sentAt: Date.now(), fresh: true })
      if (!result.accepted) throw new Error('It was not taken.')
      change(copy.id, { state: 'sent', why: '', at: Date.now() })
    } catch (error) {
      change(copy.id, { state: 'failed', why: error instanceof Error && error.message !== '' ? error.message : 'It did not go through.' })
    } finally {
      going.delete(copy.id)
    }
  }

  return {
    ...readSendTo(storage(), Date.now()),
    send: async (item, picked) => {
      const target = settledTarget(picked, get().copies, Date.now())
      if (payloadOf(item) === null || !maySend(get().copies, item.id, target.chat, Date.now())) return
      // One that seems to have failed may have landed with its answer lost: it goes again under the id it had.
      const failed = get().copies.find((each) => each.source === item.id && each.chat === target.chat && each.state === 'failed')
      if (failed !== undefined) return get().retry(item, failed.id)
      const copy: SentCopy = {
        // 'copy-': the answer stays in that chat instead of being reported to the main agent (main/runtime/send-once.ts).
        id: `copy-${crypto.randomUUID()}`,
        source: item.id,
        chat: target.chat,
        project: target.project,
        name: target.name,
        at: Date.now(),
        state: 'waiting',
        why: '',
      }
      // One line per chat: a copy sent there before makes way for this one.
      const others = get().copies.filter((each) => !(each.source === item.id && each.chat === target.chat))
      keep({ copies: [...others, copy].slice(-KEPT), recent: rememberTarget(target, get().recent) })
      await deliver(item, copy)
    },
    retry: async (item, id) => {
      const copy = get().copies.find((each) => each.id === id)
      if (copy === undefined || copy.state === 'sent' || going.has(id)) return
      // Left waiting when the window closed, and only seen again long after: it is not sent by itself any more.
      if (copy.state === 'waiting' && Date.now() - copy.at >= RESUME_MS) return change(id, { state: 'failed', why: CLOSED })
      if (copy.state === 'failed') change(id, { state: 'waiting', why: '' })
      await deliver(item, copy)
    },
  }
})
