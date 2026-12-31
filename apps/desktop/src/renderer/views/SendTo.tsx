/**
 * "Send to another chat" in the chat page: the two items in a message's own actions, the picker, the one-click button
 * under his newest message, and the quiet line under one that was sent. Only his click sends (lib/send-to.ts).
 */
import { MAIN_CHAT, type ChatItem } from '@agent/core'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

import { agent } from '../bridge'
import { pickLine } from '../lib/ai'
import { openChat } from '../lib/chat-actions'
import { threadRowsOf } from '../lib/chat-rows'
import { chatTitleOf } from '../lib/chats'
import { directTarget, isSendable, isWritingDown, payloadOf, sendTargets, type SendTarget, type SentCopy } from '../lib/send-to'
import { useData, useEntity } from '../state/useData'
import { CHAT_GONE, useSendTo } from '../state/useSendTo'
import { useSettings } from '../state/useSettings'
import { IconButton } from '../ui/bits'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { Mascot } from '../ui/Mascot'
import { ProjectTile } from '../ui/ProjectTile'

interface SendToChat {
  targets: SendTarget[]
  direct: SendTarget | null
  /** The message the one-click button is under, or null. */
  buttonAt: string | null
  choose: (item: ChatItem) => void
}

const SendToContext = createContext<SendToChat | null>(null)

/** Wraps a chat's thread: what its messages can be sent to, and the picker they open. */
export function SendToProvider({ chat, buttonAt, children }: { chat: string; buttonAt: string | null; children: ReactNode }): JSX.Element {
  const projects = useEntity('project')
  const settings = useSettings((state) => state.settings)
  const recent = useSendTo((state) => state.recent)
  const [picking, setPicking] = useState<ChatItem | null>(null)
  const agentName = settings?.agentName.trim() || 'Your agent'
  const setting = settings?.sendButtonTo ?? 'last'
  useEffect(() => setPicking(null), [chat])
  const value = useMemo((): SendToChat => {
    const targets = sendTargets(projects, agentName, chat, recent)
    return { targets, direct: directTarget(targets, recent, setting), buttonAt: setting === 'off' ? null : buttonAt, choose: setPicking }
  }, [projects, agentName, chat, recent, setting, buttonAt])
  return (
    <SendToContext.Provider value={value}>
      {children}
      {picking === null ? null : <SendToDialog item={picking} targets={value.targets} onClose={() => setPicking(null)} />}
    </SendToContext.Provider>
  )
}

/** Whether the one-click button shows under this message: his newest, with somewhere to send it that it has not gone yet. */
function useButton(item: ChatItem): { here: SendToChat | null; shown: boolean } {
  const here = useContext(SendToContext)
  const copies = useSendTo((state) => state.copies)
  const shown =
    here !== null && here.buttonAt === item.id && here.targets.length > 0 && payloadOf(item) !== null && !copies.some((copy) => copy.source === item.id && copy.chat === here.direct?.chat)
  return { here, shown }
}

/** In a message's own row of actions, beside Copy. Nothing on a message that is not his. */
export function SendToActions({ item }: { item: ChatItem }): JSX.Element | null {
  const { here, shown } = useButton(item)
  const send = useSendTo((state) => state.send)
  if (here === null || here.targets.length === 0 || !isSendable(item)) return null
  const writing = isWritingDown(item)
  if (!writing && payloadOf(item) === null) return null
  const direct = here.direct
  return (
    <>
      {direct !== null && !shown ? (
        <button type="button" className="copy-btn send-to-direct" disabled={writing} title={writing ? 'Still being written down' : undefined} onClick={() => void send(item, direct)}>
          <Icon name="arrow" size={16} />
          <span>Send to {direct.name}</span>
        </button>
      ) : null}
      <button type="button" className="copy-btn" disabled={writing} title={writing ? 'Still being written down' : undefined} onClick={() => here.choose(item)}>
        <Icon name="chat" size={16} />
        <span>Send to another chat</span>
      </button>
    </>
  )
}

/** Under one of his messages: where it was sent, and on his newest one the one-click button. */
export function SendToFooter({ item }: { item: ChatItem }): JSX.Element | null {
  const { here, shown } = useButton(item)
  const all = useSendTo((state) => state.copies)
  const send = useSendTo((state) => state.send)
  const copies = useMemo(() => all.filter((copy) => copy.source === item.id), [all, item.id])
  if (here === null || (copies.length === 0 && !shown)) return null
  const direct = here.direct
  return (
    <div className="send-to">
      {copies.map((copy) => (
        <CopyLine key={copy.id} item={item} copy={copy} onChoose={() => here.choose(item)} />
      ))}
      {shown ? (
        <button type="button" className="send-to-btn" onClick={() => (direct === null ? here.choose(item) : void send(item, direct))}>
          <Icon name="arrow" size={14} />
          <span>{direct === null ? 'Send to another chat' : `Send to ${direct.name}`}</span>
        </button>
      ) : null}
    </div>
  )
}

function CopyLine({ item, copy, onChoose }: { item: ChatItem; copy: SentCopy; onChoose: () => void }): JSX.Element {
  const retry = useSendTo((state) => state.retry)
  // One the window closed on goes out now, with the id it had: if it did land, it is not sent again.
  useEffect(() => {
    if (copy.state === 'waiting') void retry(item, copy.id)
    // Only when the line first shows.
  }, [copy.id])
  if (copy.state === 'waiting') {
    return (
      <span className="send-to-line" role="status">
        <Icon name="clock" size={14} />
        Sending to {copy.name}
      </span>
    )
  }
  if (copy.state === 'failed') {
    const gone = copy.why === CHAT_GONE
    return (
      <span className="send-to-line failed" role="alert">
        <Icon name="x" size={14} />
        <span>
          Not sent to {copy.name}. {copy.why}
        </span>
        <button type="button" className="u-retry" onClick={() => (gone ? onChoose() : void retry(item, copy.id))}>
          {gone ? 'Choose a chat' : 'Try again'}
        </button>
      </span>
    )
  }
  return (
    <button type="button" className="send-to-line open" title={`Open ${copy.name}`} onClick={() => openChat(copy.chat)}>
      <Icon name="check" size={14} />
      Sent to {copy.name}
    </button>
  )
}

/** What each chat on the list runs on, read once per chat while the picker is open. */
function useModels(chats: readonly string[]): Record<string, string> {
  const settings = useSettings((state) => state.settings)
  const [models, setModels] = useState<Record<string, string>>({})
  const wanted = chats.join(' ')
  useEffect(() => {
    let live = true
    for (const chat of wanted.split(' ').filter((each) => each !== '')) {
      agent.settings.accounts
        .chatBrain(chat)
        .then((brain) => {
          if (live) setModels((now) => ({ ...now, [chat]: pickLine(settings, brain.main.using) }))
        })
        .catch(() => {
          // An older brain that cannot say: the row shows the chat without its model.
        })
    }
    return () => {
      live = false
    }
  }, [wanted, settings])
  return models
}

/** His chats and projects, the last one he used first, each with what it runs on. One click sends. */
function SendToDialog({ item, targets, onClose }: { item: ChatItem; targets: SendTarget[]; onClose: () => void }): JSX.Element {
  // The list keeps the order it opened with: a row must not move under his pointer.
  const [list] = useState(targets)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const send = useSendTo((state) => state.send)
  const projects = useEntity('project')
  const mascot = useSettings((state) => state.settings?.mascot ?? 'scout')
  const expanded = list.find((target) => target.project === open)
  const models = useModels(useMemo(() => [...list.filter((target) => !target.fresh).map((target) => target.chat), ...(expanded?.others.slice(0, 12) ?? [])], [list, expanded]))
  const words = query.trim().toLowerCase()
  const shown = words === '' ? list : list.filter((target) => target.name.toLowerCase().includes(words))
  const said = item.text.trim()
  const files = payloadOf(item)?.attachments.length ?? 0
  const pick = (target: SendTarget): void => {
    onClose()
    void send(item, target)
  }
  return (
    <Dialog label="Send to another chat" onClose={onClose} className="send-to-dialog">
      <div className="send-to-head">
        <h2 className="h2">Send to another chat</h2>
        <IconButton icon="x" label="Close" onClick={onClose} />
      </div>
      <div className="send-to-said">
        {said === '' ? null : <span>{said}</span>}
        {files > 0 ? <span className="send-to-files">{files === 1 ? 'With 1 file' : `With ${files} files`}</span> : null}
      </div>
      {list.length > 8 ? <input type="text" className="input" aria-label="Search chats" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} /> : null}
      <div className="send-to-list">
        {shown.length === 0 ? <p className="send-to-none">No chat with that name.</p> : null}
        {shown.map((target) => {
          const project = projects.find((row) => row.id === target.project)
          const line = target.fresh ? 'New chat' : (models[target.chat] ?? '')
          const unfolded = open === target.project
          return (
            <div key={target.project} className="send-to-item">
              <div className="send-to-row">
                <button type="button" className="send-to-pick" onClick={() => pick(target)}>
                  {project === undefined ? <Mascot id={mascot} size={36} /> : <ProjectTile icon={project.icon} size={36} />}
                  <span className="send-to-text">
                    <b>{target.name}</b>
                    <span>{line}</span>
                  </span>
                </button>
                {target.others.length > 0 ? (
                  <button type="button" className="send-to-more" aria-expanded={unfolded} aria-label={`Other chats in ${target.name}`} title={`Other chats in ${target.name}`} onClick={() => setOpen(unfolded ? null : target.project)}>
                    <Icon name={unfolded ? 'chevd' : 'chev'} size={18} />
                  </button>
                ) : null}
              </div>
              {unfolded
                ? target.others.slice(0, 12).map((chat) => (
                    <button key={chat} type="button" className="send-to-other" onClick={() => pick({ ...target, chat })}>
                      <OtherTitle chat={chat} />
                      <span>{models[chat] ?? ''}</span>
                    </button>
                  ))
                : null}
            </div>
          )
        })}
      </div>
    </Dialog>
  )
}

function OtherTitle({ chat }: { chat: string }): JSX.Element {
  const title = useData((state) => chatTitleOf(threadRowsOf(state.rows.chat_item, chat)))
  return <b>{chat === MAIN_CHAT || title === '' ? 'Earlier chat' : title}</b>
}
