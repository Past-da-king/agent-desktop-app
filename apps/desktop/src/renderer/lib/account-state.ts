/**
 * What an account's row says, and the one thing its button does (11 Dec 2026).
 *
 * Before this, a signed-out plan account said "Not signed in. Use Change, then Sign in." (a dead end, pointing at a
 * dialog), an API-key account had no state at all (the engine never reports those accounts), and a key the provider had
 * started refusing still read "Key saved". One pure function now decides the pill, the line and the action, so the row
 * cannot drift from the state and a test can read it.
 */
import type { AiAccount, AiAccountStatus } from '@agent/core'

export type AccountAction = 'sign-in' | 'check' | 'key' | 'none'

export interface AccountView {
  /** The pill's tone: a working account, one that needs an eye, one that is simply not set up. */
  tone: 'ok' | 'warn' | 'mute'
  pill: string
  /** The one line under the name: what is wrong (or fine) in plain words. */
  line: string
  /** What the row's one action is. 'key' means the fix is the key field in the row itself, not a button. */
  action: AccountAction
  actionLabel: string
  /** True when the key field belongs in the row: nothing saved yet, refused, or the person asked to replace it. */
  wantsKey: boolean
}

function resetsIn(at: number | null): string {
  if (at === null) return ''
  const minutes = Math.round((at - Date.now()) / 60_000)
  if (minutes <= 0) return 'resetting now'
  if (minutes < 90) return `resets in ${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `resets in ${hours} h` : `resets in ${Math.round(hours / 24)} days`
}

/** The view of a plan account (Claude or ChatGPT), from the engine's own answer. */
function planView(account: AiAccount, status: AiAccountStatus): AccountView {
  const name = account.kind === 'codex' ? 'ChatGPT' : account.kind === 'antigravity' ? 'Gemini' : 'Claude'
  if (status.signedIn) {
    const who = status.email === '' ? `Signed in to ${name} on this computer.` : `Signed in to ${name} as ${status.email}${status.plan === '' ? '' : ` (${status.plan})`}.`
    if (status.limited) {
      const soonest = status.usage.filter((window) => window.resetsAt !== null).map((window) => window.resetsAt as number).sort((a, b) => a - b)[0]
      const when = soonest === undefined ? '' : ` ${resetsIn(soonest)}.`
      return { tone: 'warn', pill: 'At its limit', line: `This plan is at its limit.${when} Check again, or carry on with another ${name} account.`, action: 'check', actionLabel: 'Check again', wantsKey: false }
    }
    return { tone: 'ok', pill: status.plan === '' ? 'Signed in' : status.plan, line: who, action: 'check', actionLabel: 'Check', wantsKey: false }
  }
  // Signed out: say what actually happened, not where a button lives.
  const ended = status.signInResult
  const why =
    ended === undefined
      ? `${name} is not signed in on this computer.`
      : ended.cancelled === true
        ? `The last sign-in was cancelled. ${name} is still not signed in.`
        : `The last sign-in did not finish. ${ended.message}`
  return { tone: 'mute', pill: 'Signed out', line: why, action: 'sign-in', actionLabel: `Sign in to ${name}`, wantsKey: false }
}

/** The view of an API-key account: no key, a key that was refused, or a key that works. */
function apiView(account: AiAccount, status: AiAccountStatus | undefined): AccountView {
  const checked = status?.checked ?? null
  if (!account.hasKey) {
    return { tone: 'mute', pill: 'No key', line: 'No key saved for this account. Paste one below and it is checked straight away.', action: 'key', actionLabel: 'Save and check', wantsKey: true }
  }
  if (checked !== null && !checked.ok) {
    return { tone: 'warn', pill: 'Key refused', line: `${checked.message} Paste a new key for this account.`, action: 'key', actionLabel: 'Save and check', wantsKey: true }
  }
  if (checked === null) {
    return { tone: 'ok', pill: 'Key saved', line: 'Key saved. It has not been checked yet.', action: 'check', actionLabel: 'Check', wantsKey: false }
  }
  return { tone: 'ok', pill: 'Key saved', line: checked.message, action: 'check', actionLabel: 'Check', wantsKey: false }
}

/** The row's pill, line and one action for any account kind. */
export function accountView(account: AiAccount, status: AiAccountStatus | undefined): AccountView {
  if (account.kind === 'api') return apiView(account, status)
  if (status === undefined) {
    return { tone: 'mute', pill: 'Not checked', line: 'This computer has not checked this account yet.', action: 'check', actionLabel: 'Check', wantsKey: false }
  }
  return planView(account, status)
}
