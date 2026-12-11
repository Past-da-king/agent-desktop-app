/**
 * Signing a signed-out account back in, from the desktop app (11 Dec 2026).
 *
 * The card used to look dead: `signInPrompt()` returned null until the engine had printed its address, so for the
 * first seconds of every sign-in (and for ever, when an engine printed nothing) the row showed no running sign-in at
 * all; the engine's last line only ever arrived as a toast, so a failure left the card saying "Not signed in"; and
 * nothing recorded how the sign-in ended. These tests drive the REAL CliHost.login against stand-in engines that
 * behave like the real ones (an address and a pasted code for Claude, a device address and a one-time code for Codex),
 * in a scratch account home under a temp dir. No real credential and no ~/.claude or ~/.codex is touched.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AiAccount, type AiAccountStatus, type Settings } from '@agent/core'

import { AccountChecks, withApiAccounts } from '../src/main/account-checks'
import { CliHost } from '../src/main/runtime/cli-host'
import { accountView } from '../src/renderer/lib/account-state'

let root = ''
let fakeHome = ''
let cli: CliHost
let list: AiAccount[] = []
const saved: Record<string, string | undefined> = {}
const plan = (id: string, kind: 'claude' | 'codex'): AiAccount => ({ id, label: id, kind, model: '', hasKey: false })
const settings = (): Settings => ({ ...DEFAULT_SETTINGS, accounts: list })

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.sig`
}
const AUTH = JSON.stringify({ tokens: { id_token: jwt({ email: 'info@example.org', 'https://api.openai.com/auth': { chatgpt_plan_type: 'team' } }), access_token: 'x' } })

/**
 * One stand-in engine for both plans, driven by STUB_MODE. It records every start (its pid) so a test can prove a
 * second sign-in really kills the first, and it only ever reads what the real engines read.
 */
const STUB = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const mode = process.env.STUB_MODE || 'claude-code'
const home = process.env.CLAUDE_CONFIG_DIR || process.env.CODEX_HOME || process.cwd()
fs.mkdirSync(home, { recursive: true })
fs.appendFileSync(path.join(home, 'pids.txt'), process.pid + '\\n')
const args = process.argv.slice(2).join(' ')
fs.writeFileSync(path.join(home, 'args.txt'), args + '\\n')

function codexLogin() {
  fs.writeFileSync(path.join(home, 'auth.json'), ${JSON.stringify(AUTH)})
  console.log('Successfully logged in')
  process.exit(0)
}

if (mode === 'claude-code') {
  console.log('Opening browser to sign in')
  console.log('If the browser did not open, visit: https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1')
  process.stdout.write('Paste code here if prompted > ')
  process.stdin.setEncoding('utf8')
  process.stdin.once('data', (line) => {
    fs.writeFileSync(path.join(home, 'pasted.txt'), line.trim())
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't', refreshToken: 'r', subscriptionType: 'max' } }))
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@example.com' } }))
    console.log('Login successful')
    process.exit(0)
  })
} else if (mode === 'claude-fail') {
  console.log('Opening browser to sign in')
  console.log('Error: could not complete the login. Your session expired.')
  process.exit(2)
} else if (mode === 'claude-mute') {
  // Prints nothing at all, and never finishes: the card must still say a sign-in is running.
  setInterval(() => {}, 1000)
} else if (mode === 'codex-device') {
  console.log('Follow these steps')
  console.log('1. Open this link')
  console.log('   https://chatgpt.com/device')
  console.log('2. Enter this one-time code')
  console.log('   ABCD-1234')
  const wait = setInterval(() => {
    if (fs.existsSync(path.join(home, 'approve'))) {
      clearInterval(wait)
      codexLogin()
    }
  }, 25)
} else if (mode === 'codex-mute') {
  setInterval(() => {}, 1000)
}
`

function setMode(mode: string): void {
  process.env['STUB_MODE'] = mode
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-signedout-'))
  fakeHome = join(root, 'home')
  mkdirSync(fakeHome, { recursive: true })
  const stub = join(root, 'fake-engine')
  writeFileSync(stub, STUB)
  chmodSync(stub, 0o755)
  for (const key of ['AGENT_CLAUDE_PATH', 'AGENT_CODEX_PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'BROWSER', 'STUB_MODE']) saved[key] = process.env[key]
  process.env['AGENT_CLAUDE_PATH'] = stub
  process.env['AGENT_CODEX_PATH'] = stub
  delete process.env['CODEX_HOME']
  delete process.env['CLAUDE_CONFIG_DIR']
  list = [plan('k1', 'claude'), plan('k2', 'claude'), plan('c1', 'codex'), plan('c2', 'codex')]
  cli = new CliHost(join(root, 'cli'), settings, process.cwd(), { home: fakeHome, root: join(root, 'accounts'), env: { ...process.env } })
  // The first account of each kind keeps the computer's own login; the others get a fresh home of their own.
  cli.entry('claude', 'k1')
  cli.entry('codex', 'c1')
})

afterEach(async () => {
  await cli.close()
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

/** The pids the stand-in engine recorded, oldest first. */
function pids(home: string): number[] {
  if (!existsSync(join(home, 'pids.txt'))) return []
  return readFileSync(join(home, 'pids.txt'), 'utf8')
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isFinite(pid) && pid > 0)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('Claude: signed out, and signing back in', () => {
  it('shows a running sign-in at once, surfaces the address, takes the pasted code and names the account', async () => {
    setMode('claude-code')
    const home = cli.entry('claude', 'k2').dir
    const opened: string[] = []
    const done = cli.login('claude', (url) => opened.push(url), 'k2', { mode: 'window' })
    // The card must be able to say "a sign-in is running" before the engine has printed anything at all.
    expect(cli.signInPrompt('k2')).toMatchObject({ needsPaste: true })
    await until(() => (cli.signInPrompt('k2')?.url ?? '') !== '')
    expect(cli.signInPrompt('k2')).toMatchObject({ url: 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1', needsPaste: true })
    // The app's own private window gets the address; the paste field is in the row from the start.
    expect(opened).toEqual(['https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1'])
    expect(cli.submitSignInCode('k2', 'CODE-FROM-PAGE#state')).toBe(true)
    const result = await done
    expect(result.ok).toBe(true)
    expect(result.message).toBe('Signed in to Claude as b@example.com (Max).')
    expect(readFileSync(join(home, 'pasted.txt'), 'utf8').trim()).toBe('CODE-FROM-PAGE#state')
    // Nothing is left hanging on the card, and the result is kept so it can be read even if the answer was missed.
    expect(cli.signInPrompt('k2')).toBeNull()
    expect(cli.signInResult('k2')).toMatchObject({ ok: true, message: 'Signed in to Claude as b@example.com (Max).' })
    expect(cli.signedIn('claude', 'k2')).toBe(true)
    const status = await cli.status(list)
    expect(status.find((each) => each.id === 'k2')).toMatchObject({ signedIn: true, signInResult: { ok: true } })
  })

  it("says what the engine said when it fails, instead of leaving a dead card", async () => {
    setMode('claude-fail')
    const result = await cli.login('claude', () => undefined, 'k2', { mode: 'code' })
    expect(result.ok).toBe(false)
    expect(result.message).toBe('Error: could not complete the login. Your session expired.')
    expect(cli.signInPrompt('k2')).toBeNull()
    expect(cli.signInResult('k2')).toMatchObject({ ok: false, message: 'Error: could not complete the login. Your session expired.' })
    const status = await cli.status(list)
    expect(status.find((each) => each.id === 'k2')).toMatchObject({ signedIn: false, signInResult: { ok: false } })
  })
})

describe('Codex: the device code', () => {
  it('parses the address and the one-time code, and only opens a window when asked to', async () => {
    setMode('codex-device')
    const home = cli.entry('codex', 'c2').dir
    const opened: string[] = []
    const done = cli.login('codex', (url) => opened.push(url), 'c2', { mode: 'code' })
    await until(() => (cli.signInPrompt('c2')?.code ?? '') !== '')
    expect(cli.signInPrompt('c2')).toMatchObject({ url: 'https://chatgpt.com/device', code: 'ABCD-1234', needsPaste: false })
    expect(opened).toEqual([])
    expect(readFileSync(join(home, 'args.txt'), 'utf8').trim()).toBe('login --device-auth')
    writeFileSync(join(home, 'approve'), '1')
    const result = await done
    expect(result).toMatchObject({ ok: true, message: 'Signed in to ChatGPT as info@example.org (Team).' })
    expect(cli.signInResult('c2')).toMatchObject({ ok: true })
  })
})

describe('Nothing hangs and nothing stacks', () => {
  it('cancel stops the sign-in, says it was cancelled, and clears the card', async () => {
    setMode('codex-mute')
    const done = cli.login('codex', () => undefined, 'c2', { mode: 'code' })
    await until(() => cli.signInPrompt('c2') !== null)
    cli.cancelSignIn('c2')
    const result = await done
    expect(result.ok).toBe(false)
    expect(result.message).toBe('Sign-in cancelled.')
    expect(cli.signInPrompt('c2')).toBeNull()
    expect(cli.signInResult('c2')).toMatchObject({ ok: false, cancelled: true })
  })

  it('a second sign-in for the same account replaces the first instead of stacking on it', async () => {
    setMode('claude-mute')
    const home = cli.entry('claude', 'k2').dir
    const first = cli.login('claude', () => undefined, 'k2', { mode: 'code' })
    await until(() => pids(home).length === 1)
    setMode('claude-code')
    const second = cli.login('claude', () => undefined, 'k2', { mode: 'code' })
    await until(() => pids(home).length === 2)
    const firstResult = await first
    expect(firstResult.ok).toBe(false)
    // Replaced is not a failure the person should worry about: it says so plainly and keeps no failure on the card.
    expect(firstResult.message).toBe('Another sign-in was started for this account.')
    const [oldPid, newPid] = pids(home)
    expect(alive(oldPid as number)).toBe(false)
    expect(alive(newPid as number)).toBe(true)
    await until(() => (cli.signInPrompt('k2')?.url ?? '') !== '')
    expect(cli.submitSignInCode('k2', 'CODE')).toBe(true)
    expect((await second).ok).toBe(true)
  })

  it('a sign-in that never finishes is stopped at the cap', async () => {
    setMode('codex-mute')
    const result = await cli.login('codex', () => undefined, 'c2', { mode: 'code', timeoutMs: 300 })
    expect(result.ok).toBe(false)
    expect(result.message).toBe('The sign-in took too long. Try again.')
    expect(cli.signInPrompt('c2')).toBeNull()
    expect(cli.signInResult('c2')).toMatchObject({ ok: false })
  })
})

describe('what the row says, for every kind of account', () => {
  const claude = plan('k1', 'claude')
  const api = (hasKey: boolean): AiAccount => ({ id: 'a1', label: 'OpenCode Go', kind: 'api', provider: 'opencode_go', model: 'deepseek-v4.1-flash', hasKey })
  const row = (patch: Partial<AiAccountStatus>): AiAccountStatus => ({
    id: 'k1',
    kind: 'claude',
    label: 'Claude plan',
    signedIn: false,
    email: '',
    plan: '',
    usage: [],
    usageAt: 0,
    limited: false,
    sharedLogin: false,
    ...patch,
  })

  it('a signed-out plan says it is signed out and offers the sign-in, not a dialog', () => {
    const view = accountView(claude, row({}))
    expect(view).toMatchObject({ tone: 'mute', pill: 'Signed out', action: 'sign-in', actionLabel: 'Sign in to Claude', wantsKey: false })
    expect(view.line).toBe('Claude is not signed in on this computer.')
  })

  it('a failed sign-in says what the engine said, and a cancelled one says it was cancelled', () => {
    expect(accountView(claude, row({ signInResult: { ok: false, message: 'Your session expired.', at: 1 } })).line).toBe('The last sign-in did not finish. Your session expired.')
    expect(accountView(claude, row({ signInResult: { ok: false, message: 'Sign-in cancelled.', at: 1, cancelled: true } })).line).toBe('The last sign-in was cancelled. Claude is still not signed in.')
  })

  it('a plan at its limit says so and offers a check, not a sign-in', () => {
    const view = accountView(claude, row({ signedIn: true, email: 'b@example.com', plan: 'Max', limited: true, usage: [{ label: '5 hours', usedPercent: 100, resetsAt: Date.now() + 90_000 }] }))
    expect(view.tone).toBe('warn')
    expect(view.pill).toBe('At its limit')
    expect(view.action).toBe('check')
    expect(view.line).toContain('resets in')
  })

  it('a working plan says who it signed in as', () => {
    const view = accountView(claude, row({ signedIn: true, email: 'b@example.com', plan: 'Max' }))
    expect(view).toMatchObject({ tone: 'ok', pill: 'Max', action: 'check' })
    expect(view.line).toBe('Signed in to Claude as b@example.com (Max).')
  })

  it('an API-key account with no key, a refused key and a working key each read differently', () => {
    expect(accountView(api(false), { ...row({}), kind: 'api', id: 'a1' })).toMatchObject({ pill: 'No key', wantsKey: true, action: 'key' })
    expect(accountView(api(true), { ...row({}), kind: 'api', id: 'a1', checked: { ok: false, message: 'That key was not accepted.', at: 1 } })).toMatchObject({ tone: 'warn', pill: 'Key refused', wantsKey: true })
    expect(accountView(api(true), { ...row({}), kind: 'api', id: 'a1', checked: { ok: true, message: 'That key works.', at: 1 } })).toMatchObject({ pill: 'Key saved', wantsKey: false, line: 'That key works.' })
  })

  it('the API rows the engine never reports are added, with what their last check said', () => {
    const kept = new Map<string, string>()
    const checks = new AccountChecks({ localValue: (key) => kept.get(key) ?? null, setLocalValue: (key, value) => void kept.set(key, value) })
    checks.noteCheck('a1', { ok: false, message: 'That key was not accepted.' })
    checks.noteSignIn('k1', { ok: true, message: 'Signed in to Claude as b@example.com (Max).', at: 5_000 })
    const accounts = [plan('k1', 'claude'), api(true)]
    const rows = withApiAccounts([row({ signedIn: true, email: 'b@example.com' })], accounts, checks)
    expect(rows).toHaveLength(2)
    const keyed = rows.find((each) => each.id === 'a1')
    // A key the provider refused is not a working account, however long it has been saved.
    expect(keyed).toMatchObject({ kind: 'api', signedIn: false, checked: { ok: false, message: 'That key was not accepted.' } })
    expect(rows.find((each) => each.id === 'k1')?.signInResult).toMatchObject({ ok: true, message: 'Signed in to Claude as b@example.com (Max).' })
  })
})
