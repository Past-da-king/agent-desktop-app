/**
 * chat.sendOnce (docs/devices-protocol.md s8): a phone's message that carries its own id, so the phone can try the next
 * brain when one stops answering and the message still runs exactly once.
 *
 * - Answered as soon as the message is stored and its turn holds a lease, never after the run. That is what lets the
 *   phone give up on a frozen brain within seconds; chat.send only answers when the whole turn has ended.
 * - The user row and the lease take ids from the phone's id, so two brains can only ever write the same two rows.
 * - A frame that sat in the socket while this brain was frozen is dropped when the caller has gone (it was given to
 *   another brain) or when it is too old to be sure. A phone still connected hears `stale` and repeats it with `fresh`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface SendScope {
  rowId: string
  leaseId: string
  /** The first user row of this send has been written (later ones in the run are ordinary rows). */
  rowUsed: boolean
  /** A new turn will say when it is accepted, after its lease is stored. */
  viaBegin: boolean
  accepted: () => void
}

/** The send this code is running for, so the id reaches the row and the lease through every route a message can take. */
export const sendScope = new AsyncLocalStorage<SendScope>()

/** Long enough for a close already on its way to be read once the thread is free. */
export const SEND_SETTLE_MS = 200
/** A frame older than this may already be with another brain. The phone gives up on a brain well before it. */
export const SEND_MAX_AGE_MS = 15_000
/**
 * Past this the two clocks disagree (the phone's and this brain's) and the age above cannot be measured: a brain
 * 35 minutes fast would call every message stale (26 Nov 2026 clock class). The caller-gone and duplicate checks
 * still hold such a frame back.
 */
export const SEND_CLOCK_DISAGREE_MS = 2 * 60_000

const SEND_ID = /^[A-Za-z0-9_-]{8,64}$/

export function sendRowId(sendId: string): string {
  return `send-${sendId}`
}

/**
 * A message he sent on from another chat ('Send to another chat', 31 Dec 2026) has a send id that starts with 'copy-'.
 * It runs like any message of his, but what comes of it is not reported to the main agent: he picked a chat to keep it
 * out of that one. The id is stored with the row, so any brain that runs it knows; an older one just reports as before.
 */
export const COPY_ID = 'copy-'

export function isCopyRow(rowId: string | undefined): boolean {
  return rowId !== undefined && rowId.startsWith(sendRowId(COPY_ID))
}

/** Were these all messages he sent on (or his answer to a card such a turn left)? */
export function onlyCopies(entries: ReadonlyArray<{ itemId?: string | undefined; copied?: boolean }>): boolean {
  return entries.length > 0 && entries.every((entry) => entry.copied === true || isCopyRow(entry.itemId))
}

/**
 * Only he sends a message on, from a window or phone of his: an agent's own call and another computer's are refused.
 * (An agent, helper or routine has no tool that reaches chat.sendOnce at all: tools/app-actions.ts.)
 */
export function mayCopy(caller: { agent: boolean; kind?: string }): boolean {
  return !caller.agent && caller.kind !== 'server'
}

export function sendLeaseId(sendId: string): string {
  return `lease-send-${sendId}`
}

export interface SendOnceResult {
  accepted: boolean
  duplicate?: boolean
  stale?: boolean
}

export interface SendOnceDeps {
  exists: (rowId: string) => Promise<boolean>
  now?: () => number
  settleMs?: number
  log?: (error: unknown) => void
}

export interface SendOnceCall {
  sendId: unknown
  sentAt?: unknown
  fresh?: boolean
  isOpen?: (() => boolean) | undefined
}

export function makeSendOnce(deps: SendOnceDeps): (call: SendOnceCall, send: () => Promise<void>) => Promise<SendOnceResult> {
  const now = deps.now ?? Date.now
  const going = new Map<string, Promise<SendOnceResult>>()
  return async (call, send) => {
    const sendId = call.sendId
    if (typeof sendId !== 'string' || !SEND_ID.test(sendId)) throw new Error('A bad send id.')
    const received = now()
    await new Promise((resolve) => setTimeout(resolve, deps.settleMs ?? SEND_SETTLE_MS))
    if (call.isOpen?.() === false) throw new Error('The caller has gone.')
    const same = going.get(sendId)
    if (same !== undefined) return { ...(await same), duplicate: true }
    if (await deps.exists(sendRowId(sendId))) return { accepted: true, duplicate: true }
    if (call.fresh !== true && typeof call.sentAt === 'number') {
      const age = received - call.sentAt
      if (age > SEND_MAX_AGE_MS && age <= SEND_CLOCK_DISAGREE_MS) return { accepted: false, stale: true }
    }
    const work = new Promise<SendOnceResult>((resolve, reject) => {
      const scope: SendScope = { rowId: sendRowId(sendId), leaseId: sendLeaseId(sendId), rowUsed: false, viaBegin: false, accepted: () => resolve({ accepted: true }) }
      sendScope.run(scope, () => {
        send().then(
          // Sent on elsewhere ('@Acme ...') or to nothing to do: done is accepted too.
          () => resolve({ accepted: true }),
          (error: unknown) => {
            // Before it was accepted the phone hears why. After that the run's own error is in the chat.
            reject(error instanceof Error ? error : new Error(String(error)))
            deps.log?.(error)
          },
        )
      })
    })
    going.set(sendId, work)
    try {
      return await work
    } finally {
      going.delete(sendId)
    }
  }
}
