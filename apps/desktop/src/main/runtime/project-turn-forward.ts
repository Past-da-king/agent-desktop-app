import { createHash } from 'node:crypto'
import { MAIN_CHAT } from '@agent/core'
import { titleOfChat } from './chat-lines'
import type { DataStore } from './data'

export type ProjectEndState = 'finished' | 'stopped' | 'blocked' | 'waiting' | 'failed'
export function projectEndState(signals: { aborted: boolean; failed: boolean; waiting: boolean; blocked: boolean }): ProjectEndState {
  if (signals.aborted) return 'stopped'
  if (signals.failed) return 'failed'
  if (signals.waiting) return 'waiting'
  if (signals.blocked) return 'blocked'
  return 'finished'
}
const hash = (text: string): string => createHash('sha256').update(text.trim()).digest('hex')

export async function forwardProjectTurnEnd(input: {
  store: DataStore
  chat: string
  turn: string
  state: ProjectEndState
  text: string
  alreadySent: string[]
  alreadySentHashes?: string[]
  claimReplicated?: () => Promise<boolean>
  releaseReplicated?: () => Promise<void>
  deliver: (text: string, rowId: string) => Promise<void>
}): Promise<void> {
  const { store, chat, turn, state } = input
  const text = input.text.trim()
  if (chat === MAIN_CHAT || turn === '' || text === '') return
  const project = (await store.list('project')).find((p) => p.chats.includes(chat))
  if (project === undefined) return
  if (input.alreadySent.some((sent) => hash(sent) === hash(text)) || input.alreadySentHashes?.includes(hash(text))) return
  const rowId = 'project-end-' + hash(chat + ':' + turn)
  if (await store.get('chat_item', rowId) !== null) return
  if (input.claimReplicated !== undefined && !(await input.claimReplicated())) return
  if (store.claimProjectTurnForward === undefined || !(await store.claimProjectTurnForward(chat, turn, rowId))) return
  try {
    const title = await titleOfChat(store, chat)
    const summary = text.length <= 1500 ? text : text.slice(0, 1500) + '…'
    await input.deliver('[From project ' + project.name + ', chat ' + title + ' (' + chat + '), ' + state + '] ' + summary + ' Read the project chat for the full turn.', rowId)
  } catch (error) {
    if (await store.get('chat_item', rowId) === null) {
      await store.releaseProjectTurnForward?.(chat, turn)
      await input.releaseReplicated?.()
    }
    throw error
  }
}
