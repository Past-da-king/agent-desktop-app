/**
 * "Give to a helper" in the chat page: the item in a message's own actions, the quiet button under his newest message,
 * the list of his helper models, and the helper's answer with a reply box. Only his click starts one.
 */
import type { ChatItem, GiveModel } from '@agent/core'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

import { agent } from '../bridge'
import { helperAnswerOf, toHelperOf } from '../../shared/give'
import { openHelper } from '../lib/chat-actions'
import { attachmentsFromMeta } from '../lib/files'
import { metaOf } from '../lib/meta'
import { isSendable, isWritingDown, payloadOf } from '../lib/send-to'
import { useData, useEntity } from '../state/useData'
import { canBeDefault, notKept, useGive, type Giving } from '../state/useGive'
import { useSettings } from '../state/useSettings'
import { toast } from '../state/useToast'
import { IconButton } from '../ui/bits'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { Markdown } from '../ui/Markdown'

interface GiveHere {
  /** The message the quiet button is under, or null. */
  buttonAt: string | null
  /** His default when it can run: one click sends with it. */
  direct: GiveModel | null
  give: (item: ChatItem, model: GiveModel) => void
  choose: (item: ChatItem) => void
}

const GiveContext = createContext<GiveHere | null>(null)

/** Wraps a chat's thread: what "Give to a helper" does there, and the list it opens. */
export function GiveProvider({ chat, buttonAt, children }: { chat: string; buttonAt: string | null; children: ReactNode }): JSX.Element {
  const choices = useGive((state) => state.choices)
  const load = useGive((state) => state.load)
  const giveNow = useGive((state) => state.give)
  const settings = useSettings((state) => state.settings)
  const prefs = useEntity('pref')
  const [picking, setPicking] = useState<{ item: ChatItem; why: string } | null>(null)
  // His accounts, or a choice he made on another device, changed: asked again, so the name shown is always the one there is.
  useEffect(() => void load(chat), [load, chat, prefs, settings?.accounts, settings?.ai])
  useEffect(() => setPicking(null), [chat])
  const off = settings?.sendButtonTo === 'off'
  const value = useMemo((): GiveHere | null => {
    if (choices === null || choices.models.length === 0) return null
    const wanted = choices.default
    return {
      buttonAt: off ? null : buttonAt,
      direct: wanted === null ? null : (choices.models.find((each) => each.account === wanted.account && each.model === wanted.model) ?? null),
      give: (item, model) => void giveNow(item, model).then((why) => why !== '' && setPicking({ item, why })),
      choose: (item) => {
        void load(chat)
        setPicking({ item, why: '' })
      },
    }
  }, [choices, buttonAt, off, giveNow, load, chat])
  return (
    <GiveContext.Provider value={value}>
      {children}
      {picking === null || value === null ? null : (
        <GiveDialog
          item={picking.item}
          why={picking.why}
          onPick={(model) => {
            setPicking(null)
            value.give(picking.item, model)
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </GiveContext.Provider>
  )
}

/** The helpers started from this message, newest last. The rows say so, so every device of his shows the same. */
function useGivenFrom(source: string): ChatItem[] {
  const rows = useData((state) => state.rows.chat_item)
  return useMemo(() => rows.filter((row) => row.kind === 'helper' && metaOf(row)['given'] === source), [rows, source])
}

function useButton(item: ChatItem): { here: GiveHere | null; shown: boolean; given: ChatItem[]; giving: Giving[] } {
  const here = useContext(GiveContext)
  const given = useGivenFrom(item.id)
  const all = useGive((state) => state.giving)
  const giving = useMemo(() => all.filter((each) => each.source === item.id), [all, item.id])
  return { here, given, giving, shown: here !== null && here.buttonAt === item.id && given.length === 0 && giving.length === 0 && payloadOf(item) !== null }
}

/** One click with his default; the list one step away. With no default the click opens the list. */
function GiveButtons({ item, here, className, icon }: { item: ChatItem; here: GiveHere; className: string; icon: number }): JSX.Element {
  const writing = isWritingDown(item)
  const direct = here.direct
  const title = writing ? 'Still being written down' : undefined
  return (
    <span className="give">
      <button type="button" className={className} disabled={writing} title={title} onClick={() => (direct === null ? here.choose(item) : here.give(item, direct))}>
        <Icon name="bolt" size={icon} />
        <span>Give to a helper</span>
        {direct === null ? null : <span className="give-model">{direct.name}</span>}
      </button>
      {direct === null ? null : (
        <button type="button" className={`${className} give-change`} disabled={writing} aria-label="Choose another model for this message" title={title ?? 'Choose another model'} onClick={() => here.choose(item)}>
          <Icon name="chevd" size={icon} />
        </button>
      )}
    </span>
  )
}

/** In a message's own row of actions. Nothing on a message that is not his. */
export function GiveAction({ item }: { item: ChatItem }): JSX.Element | null {
  const { here, shown } = useButton(item)
  if (here === null || shown || !isSendable(item) || (!isWritingDown(item) && payloadOf(item) === null)) return null
  return <GiveButtons item={item} here={here} className="copy-btn" icon={16} />
}

/** Under one of his messages: the helpers it went to, and on his newest one the quiet button. */
export function GiveFooter({ item }: { item: ChatItem }): JSX.Element | null {
  const { here, shown, given, giving } = useButton(item)
  if (given.length === 0 && giving.length === 0 && !shown) return null
  return (
    <div className="send-to">
      {given.map((row) => (
        <button key={row.id} type="button" className="send-to-line open" title="Open this helper" onClick={() => openHelper(row.id)}>
          <Icon name={metaOf(row)['state'] === 'working' ? 'clock' : 'check'} size={14} />
          <span>Given to {String(metaOf(row)['modelName'] ?? '') || 'a helper'}</span>
        </button>
      ))}
      {giving.map((each) => (
        <GivingLine key={each.id} giving={each} />
      ))}
      {shown && here !== null ? <GiveButtons item={item} here={here} className="send-to-btn" icon={14} /> : null}
    </div>
  )
}

function GivingLine({ giving }: { giving: Giving }): JSX.Element {
  const retry = useGive((state) => state.retry)
  // One the window closed on goes out now, with the id it had: if it did land, no second helper starts.
  useEffect(() => {
    if (giving.state === 'waiting') void retry(giving.id)
    // Only when the line first shows.
  }, [giving.id])
  if (giving.state === 'waiting') {
    return (
      <span className="send-to-line" role="status">
        <Icon name="clock" size={14} />
        <span>Giving it to {giving.name}</span>
      </span>
    )
  }
  return (
    <span className="send-to-line failed" role="alert">
      <Icon name="x" size={14} />
      <span>Not given to {giving.name}. {giving.why}</span>
      <button type="button" className="u-retry" onClick={() => void retry(giving.id)}>
        Try again
      </button>
    </span>
  )
}

/** "Account · model" in two lines: the model is what he picks by. */
function namesOf(model: GiveModel): { title: string; line: string } {
  const at = model.name.lastIndexOf(' · ')
  return at < 0 ? { title: model.name, line: '' } : { title: model.name.slice(at + 3), line: model.name.slice(0, at) }
}

/** Every helper model he has set up, the last one he used first. One click sends; Default is kept for all his devices. */
function GiveDialog({ item, why, onPick, onClose }: { item: ChatItem; why: string; onPick: (model: GiveModel) => void; onClose: () => void }): JSX.Element {
  const choices = useGive((state) => state.choices)
  const said = item.text.trim()
  const files = attachmentsFromMeta(metaOf(item)['attachments']).length
  const note = why !== '' ? why : choices !== null && choices.lost !== '' ? `Your default, ${choices.lost}, cannot run now. Pick another.` : ''
  return (
    <Dialog label="Give to a helper" onClose={onClose} className="send-to-dialog">
      <div className="send-to-head">
        <h2 className="h2">Give to a helper</h2>
        <IconButton icon="x" label="Close" onClick={onClose} />
      </div>
      <div className="send-to-said">
        {said === '' ? null : <span>{said}</span>}
        {files > 0 ? <span className="send-to-files">{files === 1 ? 'With 1 file' : `With ${files} files`}</span> : null}
      </div>
      {note === '' ? null : (
        <p className="give-note" role="status">
          {note}
        </p>
      )}
      <GiveModels onPick={onPick} />
      <p className="give-foot">A default sends with one click, on all your devices.</p>
    </Dialog>
  )
}

/** The rows of the list. Settings shows the same ones, where a click only sets the default. */
function GiveModels({ onPick }: { onPick: (model: GiveModel) => void }): JSX.Element {
  const choices = useGive((state) => state.choices)
  const general = useGive((state) => state.general)
  const setDefault = useGive((state) => state.setDefault)
  // The list keeps the order it opened with: a row must not move under his pointer.
  const [order] = useState(() => (choices?.models ?? []).map((each) => `${each.account} ${each.model}`))
  const models = [...(choices?.models ?? [])].sort((a, b) => order.indexOf(`${a.account} ${a.model}`) - order.indexOf(`${b.account} ${b.model}`))
  const isDefault = (model: GiveModel): boolean => choices?.default?.account === model.account && choices.default.model === model.model
  return (
    <div className="send-to-list">
      {models.map((model) => {
        const names = namesOf(model)
        const chosen = isDefault(model)
        return (
          <div key={`${model.account} ${model.model}`} className="send-to-row give-row">
            <button type="button" className="send-to-pick" disabled={!model.ready} onClick={() => onPick(model)}>
              <span className="send-to-text">
                <b>{names.title}</b>
                <span>{model.ready ? names.line : model.why}</span>
              </span>
            </button>
            {canBeDefault(general, model) || chosen ? (
              <button
                type="button"
                className={`give-default${chosen ? ' on' : ''}`}
                aria-pressed={chosen}
                disabled={!model.ready && !chosen}
                aria-label={chosen ? `${model.name} is the default. Clear it` : `Make ${model.name} the default`}
                onClick={() => void setDefault(chosen ? null : { account: model.account, model: model.model }).catch((cause: unknown) => toast(notKept(cause)))}
              >
                {chosen ? <Icon name="check" size={14} /> : null}
                {chosen ? 'Default' : 'Set default'}
              </button>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** Writes to a helper he started: from its answer, or from its own view. */
export function HelperReplyBox({ id, name, onSent }: { id: string; name: string; onSent?: () => void }): JSX.Element {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState<{ id: string; text: string } | null>(null)
  const [failed, setFailed] = useState<{ id: string; text: string } | null>(null)
  const send = (): void => {
    const words = draft.trim()
    if (words === '' || sending !== null) return
    // The same words tried again keep their id: a reply whose answer was lost is not said twice.
    const one = failed !== null && failed.text === words ? failed : { id: `reply-${crypto.randomUUID()}`, text: words }
    setSending(one)
    const input = { replyId: one.id, helper: id, text: words }
    void (async () => {
      let result = await agent.helpers.reply({ ...input, sentAt: Date.now() })
      if (result.stale === true) result = await agent.helpers.reply({ ...input, sentAt: Date.now(), fresh: true })
      if (!result.accepted) throw new Error(result.message ?? '')
    })().then(
      () => {
        setSending(null)
        setFailed(null)
        setDraft('')
        onSent?.()
      },
      () => {
        setSending(null)
        setFailed(one)
        toast(`That reply to ${name} did not go. It is still in the box.`)
      },
    )
  }
  return (
    <div className="mention-reply-box">
      <textarea
        rows={2}
        value={draft}
        disabled={sending !== null}
        aria-label={`Reply to ${name}`}
        placeholder={`Reply to ${name}`}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            send()
          }
        }}
      />
      <button type="button" className="send" aria-label={`Send to ${name}`} onClick={send} disabled={draft.trim() === '' || sending !== null}>
        <Icon name="arrow" size={20} />
      </button>
    </div>
  )
}

/** What a helper he started wrote to him, as a message from that helper. */
export function HelperAnswerCard({ item }: { item: ChatItem }): JSX.Element | null {
  const answer = helperAnswerOf(metaOf(item))
  const [replying, setReplying] = useState(false)
  if (answer === null) return null
  const said = answer.state === 'failed' ? 'could not finish' : answer.state === 'stopped' ? 'was stopped' : answer.state === 'working' ? 'is still working' : 'answered'
  return (
    <div className={`helper-answer${answer.state === 'failed' ? ' failed' : ''}`} role="group" aria-label={`Message from the helper ${answer.name}`}>
      <div className="helper-answer-head">
        <Icon name="bolt" size={16} />
        <b>{answer.name}</b>
        <span>{said}</span>
        {answer.model === '' ? null : <span className="helper-answer-model">{answer.model}</span>}
      </div>
      <div className="helper-answer-body">
        <Markdown text={item.text} />
      </div>
      <div className="mention-reply-actions">
        <button type="button" className="chip" onClick={() => setReplying((now) => !now)} aria-expanded={replying}>
          Reply
        </button>
        <button type="button" className="chip" onClick={() => openHelper(answer.id)}>
          See its work
        </button>
      </div>
      {replying ? <HelperReplyBox id={answer.id} name={answer.name} onSent={() => setReplying(false)} /> : null}
    </div>
  )
}

/** His own words to a helper: his bubble, with who it went to. */
export function ToHelperRow({ item }: { item: ChatItem }): JSX.Element | null {
  const to = toHelperOf(metaOf(item))
  if (to === null) return null
  return (
    <div className="u-row">
      <div className="u-msg">{item.text}</div>
      <button type="button" className="send-to-line open" title="Open this helper" onClick={() => openHelper(to.id)}>
        <Icon name="bolt" size={14} />
        <span>To {to.name}</span>
      </button>
    </div>
  )
}
