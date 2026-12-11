/**
 * What an account's last check said, and how its last sign-in ended, kept on this computer only (11 Dec 2026).
 *
 * The card used to have nothing to go on for an API-key account: `CliHost.status()` skips those accounts entirely, so a
 * key the provider had started refusing still read "Key saved" for ever, and the only way to try again was the Change
 * dialog. The verdict of the one tiny request is now kept here (per account, local only, never a key) and the Settings
 * row reads it. It also keeps how a sign-in ended, so the account's row can say who it signed in as, or what the engine
 * said, even when the answer itself was missed.
 */
import type { AiAccount, AiAccountStatus } from '@agent/core'

export interface AccountCheck {
  ok: boolean
  message: string
  at: number
}

/** The pieces of the app's store this needs: values kept on this computer, never synced, never a secret. */
export interface LocalValues {
  localValue(key: string): string | null
  setLocalValue(key: string, value: string): void
}

export class AccountChecks {
  constructor(
    private readonly kv: LocalValues,
    private readonly now: () => number = Date.now,
  ) {}

  private static key(what: 'check' | 'signin', id: string): string {
    return `account-${what}:${id}`
  }

  private read(key: string): (AccountCheck & { cancelled?: boolean }) | null {
    let raw: string | null = null
    try {
      raw = this.kv.localValue(key)
    } catch {
      return null
    }
    if (raw === null || raw === '') return null
    try {
      const parsed = JSON.parse(raw) as Partial<AccountCheck & { cancelled?: boolean }>
      if (typeof parsed.ok !== 'boolean' || typeof parsed.message !== 'string' || typeof parsed.at !== 'number') return null
      return { ok: parsed.ok, message: parsed.message, at: parsed.at, ...(parsed.cancelled === true ? { cancelled: true } : {}) }
    } catch {
      return null
    }
  }

  private write(key: string, value: AccountCheck): AccountCheck {
    try {
      this.kv.setLocalValue(key, JSON.stringify(value))
    } catch {
      // A value that cannot be kept is a courtesy lost, not a check that failed.
    }
    return value
  }

  /** What the last check of this account said, or null when it has not been checked since the app first saw it. */
  check(id: string): AccountCheck | null {
    return this.read(AccountChecks.key('check', id))
  }

  /** Keeps a check's verdict. */
  noteCheck(id: string, result: { ok: boolean; message: string }): AccountCheck {
    return this.write(AccountChecks.key('check', id), { ok: result.ok, message: result.message, at: this.now() })
  }

  /** How this account's last sign-in ended. */
  signIn(id: string): (AccountCheck & { cancelled?: boolean }) | null {
    return this.read(AccountChecks.key('signin', id))
  }

  /** Keeps how a sign-in ended. */
  noteSignIn(id: string, result: { ok: boolean; message: string; at?: number; cancelled?: boolean }): AccountCheck {
    return this.write(AccountChecks.key('signin', id), { ok: result.ok, message: result.message, at: result.at ?? this.now(), ...(result.cancelled === true ? { cancelled: true } : {}) })
  }

  /** The account is gone, or got a new key: its old verdict goes with it. */
  forget(id: string): void {
    for (const what of ['check', 'signin'] as const) {
      try {
        this.kv.setLocalValue(AccountChecks.key(what, id), '')
      } catch {
        // Nothing to forget.
      }
    }
  }
}

/**
 * Every account as its row shows it: the plan rows the engine reported, plus a row for every API-key account (which
 * the engine never reports), each carrying its last check and the end of its last sign-in. Pure, so a test can say
 * exactly what the Settings row will read.
 */
export function withApiAccounts(rows: AiAccountStatus[], accounts: AiAccount[], checks: AccountChecks): AiAccountStatus[] {
  const out: AiAccountStatus[] = []
  for (const account of accounts) {
    const known = rows.find((row) => row.id === account.id)
    const check = checks.check(account.id)
    const signIn = checks.signIn(account.id)
    if (account.kind === 'api') {
      out.push({
        id: account.id,
        kind: 'api',
        label: account.label,
        // A key the provider has refused is not a working account, however long it has been saved.
        signedIn: account.hasKey && check?.ok !== false,
        email: '',
        plan: '',
        usage: [],
        usageAt: 0,
        limited: false,
        sharedLogin: false,
        ...(check === null ? {} : { checked: { ok: check.ok, message: check.message, at: check.at } }),
        ...(signIn === null ? {} : { signInResult: { ok: signIn.ok, message: signIn.message, at: signIn.at, ...(signIn.cancelled === true ? { cancelled: true } : {}) } }),
      })
      continue
    }
    if (known === undefined) continue
    // The engine's own answer for a plan account wins when it is the newer one.
    const checked = known.checked !== undefined && (check === null || known.checked.at >= check.at) ? known.checked : check === null ? undefined : { ok: check.ok, message: check.message, at: check.at }
    const ended = known.signInResult !== undefined && (signIn === null || known.signInResult.at >= signIn.at) ? known.signInResult : signIn === null ? undefined : { ok: signIn.ok, message: signIn.message, at: signIn.at, ...(signIn.cancelled === true ? { cancelled: true } : {}) }
    out.push({ ...known, ...(checked === undefined ? {} : { checked }), ...(ended === undefined ? {} : { signInResult: ended }) })
  }
  return out
}
