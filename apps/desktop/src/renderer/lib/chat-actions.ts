import { MAIN_CHAT, type ChatItem, type ProjectRow } from '@agent/core'

import { agent } from '../bridge'
import { useChats } from '../state/useChats'
import { usePanel } from '../state/usePanel'
import { useUi } from '../state/useUi'
import { chatOf } from './chats'
import { newProjectChatId, projectOfChat } from './projects'
import { isDivider } from './thread'
import { toast } from '../state/useToast'

/** A fresh chat id, the same shape the main process makes (c + 16 letters and digits). */
export function newChatId(): string {
  const raw =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
  return `c${raw.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`
}

/**
 * New chat. In the main thread it is not a new chat: the conversation is compressed into a summary in the
 * background and the agent carries on fresh with it (main/memory/service.ts compressChat), and the old stretch is
 * filed into memory. In a project chat it opens a new chat in that project (startProjectChat).
 *
 * Which one is decided by the page he is on (8 Dec 2026): a project chat ON SCREEN gets a new project chat. From Home,
 * Projects, Settings or anywhere else the button means the main chat, even when the chat he last had open (kept for
 * the next time the chat page shows) was a project's; before, New chat on Home quietly opened a chat in that project.
 */
export async function startNewChat(): Promise<void> {
  const ui = useUi.getState()
  const previous = ui.route.page === 'chat' ? (ui.route.chat ?? useChats.getState().open) : MAIN_CHAT
  let projects: ProjectRow[] = []
  if (previous !== MAIN_CHAT) {
    try {
      projects = await agent.data.list('project')
    } catch {
      projects = []
    }
  }
  const project = projectOfChat(projects, previous)
  if (project !== null) {
    await startProjectChat(project)
    return
  }
  openChat(MAIN_CHAT)
  try {
    await agent.memory.newChat({ chat: MAIN_CHAT, from: MAIN_CHAT })
  } catch {
    // An older main process without memory: the thread simply carries on.
  }
  ui.focusComposer()
  ui.scrollChat()
}

/** A New chat already on its way, per project: a second press waits for it instead of making a second chat. */
const starting = new Map<string, Promise<void>>()

/**
 * A new chat in a project: its own agent with its own context. The project chat the person was in keeps going;
 * what it said so far is filed into memory in the background. A project chat with nothing in it yet is reused.
 */
export function startProjectChat(project: ProjectRow): Promise<void> {
  const already = starting.get(project.id)
  if (already !== undefined) return already
  const work = openProjectChat(project).finally(() => starting.delete(project.id))
  starting.set(project.id, work)
  return work
}

async function openProjectChat(given: ProjectRow): Promise<void> {
  const ui = useUi.getState()
  const previous = useChats.getState().open
  // The project as stored now, not as the page last drew it: the main agent may have added a chat since, and writing
  // the list back from a stale copy would drop that chat from the project (8 Dec 2026).
  let project = given
  try {
    project = (await agent.data.get('project', given.id)) ?? given
  } catch {
    project = given
  }
  const runs = useChats.getState().runs
  // Each chat's own rows by index (a few, never the whole chat table): is anything in it yet? A chat at work, or one
  // that cannot be read, counts as used: New chat must never land him in a chat with an old conversation in it.
  const said = async (chat: string): Promise<boolean> => {
    if (runs[chat]?.running === true) return true
    try {
      const rows: ChatItem[] = await agent.data.where('chat_item', { chat, exceptKinds: ['branch'], limit: 20 })
      return rows.some((row) => chatOf(row) === chat && row.kind !== 'branch' && !isDivider(row))
    } catch {
      return true
    }
  }
  let empty: string | undefined
  for (const chat of project.chats) {
    if (!(await said(chat))) {
      empty = chat
      break
    }
  }
  if (empty !== undefined) {
    openChat(empty)
    ui.focusComposer()
    return
  }
  const next = newProjectChatId()
  await agent.data.upsert('project', { id: project.id, chats: [...project.chats, next] })
  openChat(next)
  if (project.chats.includes(previous)) {
    try {
      await agent.memory.newChat({ chat: next, from: previous })
    } catch {
      // Filing is a bonus; the new chat simply starts empty.
    }
  }
  ui.focusComposer()
}

/**
 * Open a chat in full, the one way every place does it (the rail, a project's chat list, a side panel card, Needs
 * you, the title bar's card list, the agent's window.show): the chat page with that chat, at its newest message, the
 * cursor in the message box. A project chat opens under its project's header, exactly as from the project's page.
 * Where the person was is kept, so Back returns there. It does not matter which device runs the chat: its rows are
 * here, and a message typed here goes to wherever it runs.
 */
export function openChat(chat: string): void {
  const panel = usePanel.getState()
  // A helper or report open in the side panel gives way to the chat.
  if (panel.helper !== null) panel.closeHelper()
  if (panel.report !== null) panel.closeReport()
  const ui = useUi.getState()
  ui.navigate({ page: 'chat', chat })
  ui.scrollChat()
  ui.focusComposer()
}

/** Open a helper's own view (brief, steps, result): in the side panel where it shows, else over the window. */
export function openHelper(id: string): void {
  useUi.getState().closeOverlay()
  usePanel.getState().openHelper(id)
}

/** A new chat with the history up to this message; the old chat stays as it was. Opens the new one. */
export async function branchFrom(itemId: string): Promise<void> {
  try {
    const chat = await agent.chat.branch(itemId)
    openChat(chat)
    useUi.getState().focusComposer()
    toast('Branched into a new chat. The old one is unchanged.')
  } catch (error) {
    toast(error instanceof Error && error.message !== '' ? `Could not branch: ${error.message}` : 'Could not branch from that message.')
  }
}
