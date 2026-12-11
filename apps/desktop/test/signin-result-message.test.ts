import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS } from '@agent/core'

import { Store } from '../src/main/db'
import { Runner, type RunnerDeps } from '../src/main/runtime/runner'
import type { CliHost } from '../src/main/runtime/cli-host'
import { secretsView, settingsView } from './support'

/**
 * 11 Dec 2026: signing a plan account back in from the desktop app. The login could succeed and the card still read
 * like a failure ("Claude is not signed in"), because the one test message after it was what answered. Now the two
 * are said apart, and an engine that will not start says so in words he can act on.
 */

const cleanups: Array<() => void> = []
afterEach(() => cleanups.splice(0).forEach((fn) => fn()))

function makeRunner(cli: Partial<CliHost>) {
  const store = new Store(':memory:')
  cleanups.push(() => store.close())
  const deps: RunnerDeps = {
    store,
    settings: settingsView({ ...DEFAULT_SETTINGS, mode: 'subscription', cli: 'claude', cliModel: '', notifications: false }),
    secrets: secretsView(null),
    tools: [],
    emit: () => undefined,
    notify: () => undefined,
    isFocused: () => false,
    timeZone: 'UTC',
    cli: cli as CliHost,
  }
  const runner = new Runner(deps)
  cleanups.push(() => runner.dispose())
  return runner
}

const signedIn = { ok: true, message: 'Signed in to Claude as ayanda@example.com.' }

describe('signing a plan account back in, from the app', () => {
  it('the login landed and the plan answers: one clear line', async () => {
    const runner = makeRunner({
      login: async () => signedIn,
      turn: async () => ({ text: 'OK' }) as never,
      identity: () => ({ email: 'ayanda@example.com', plan: 'Max' }),
    })
    const result = await runner.cliLogin('acc-1', 'code')
    expect(result.ok).toBe(true)
    expect(result.message).toBe('Signed in to Claude as ayanda@example.com and working on your plan.')
  })

  it('the login landed but the test message did not: the sign-in is not called a failure', async () => {
    const runner = makeRunner({
      login: async () => signedIn,
      turn: async () => ({ error: 'Claude usage limit reached until 14:00' }) as never,
      identity: () => ({ email: 'ayanda@example.com', plan: 'Max' }),
    })
    const result = await runner.cliLogin('acc-1', 'window')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('Signed in to Claude as ayanda@example.com')
    expect(result.message).toContain('but the test message did not get an answer')
    expect(result.message).toContain('usage limit')
  })

  it('the engine will not start at all: said in plain words, not a dead card', async () => {
    const runner = makeRunner({
      login: async () => {
        throw new Error('spawn claude ENOENT')
      },
    })
    const result = await runner.cliLogin('acc-1', 'window')
    expect(result.ok).toBe(false)
    expect(result.message).toBe('The sign-in could not be started: spawn claude ENOENT.')
  })

  it('the engine refused the sign-in: its own words come back unchanged', async () => {
    const runner = makeRunner({ login: async () => ({ ok: false, message: 'The sign-in took too long. Try again.' }) })
    expect(await runner.cliLogin('acc-1', 'code')).toEqual({ ok: false, message: 'The sign-in took too long. Try again.' })
  })
})
