import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { antigravityFamilies, antigravityModel, findAgy, parseAntigravityModels } from '../src/main/runtime/cli-agent'
import { antigravityIdentity, engineHomeEnv } from '../src/main/runtime/account-home'
import { signInVerdict } from '../src/main/runtime/sign-in-check'

const LIST = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n')

describe('Gemini on Google AI Pro (agy)', () => {
  it('offers only Neon and Hydrogen by default, one entry each', () => {
    expect(parseAntigravityModels(LIST, antigravityFamilies({})).map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-hydrogen'])
  })
  it('lets the person offer other families', () => {
    expect(parseAntigravityModels(LIST, antigravityFamilies({ AGENT_ANTIGRAVITY_FAMILIES: 'carbon' })).map((m) => m.id)).toEqual(['gemini-4-carbon'])
  })
  it('adds the default effort to a family name and passes a full id through', () => {
    expect(antigravityModel('gemini-4-neon')).toBe('gemini-4-neon-high')
    expect(antigravityModel('gemini-4-hydrogen')).toBe('gemini-4-hydrogen-medium')
    expect(antigravityModel('gemini-4-neon-low')).toBe('gemini-4-neon-low')
    expect(antigravityModel('')).toBe('')
  })
  it('finds agy where it installs, or by override', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-'))
    expect(findAgy('', { PATH: '' }, home, 'linux')).toBeNull()
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeFileSync(join(home, '.local', 'bin', 'agy'), '')
    expect(findAgy('', { PATH: '' }, home, 'linux')).toBe(join(home, '.local', 'bin', 'agy'))
  })
  it('reads the signed-in account from the login file and keeps the real HOME for the shared login', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agyhome-'))
    expect(antigravityIdentity(dir).signedIn).toBe(false)
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), JSON.stringify({ token: 'x', id_token_email: 'a@b.c', tier_display_name: 'Google AI Pro' }))
    expect(antigravityIdentity(dir)).toEqual({ signedIn: true, email: 'a@b.c', plan: 'Google AI Pro' })
    writeFileSync(
      join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
      JSON.stringify({ token: { access_token: 'ya29.test', refresh_token: '1//test', token_type: 'Bearer' }, id_token_email: 'a@b.c' }),
    )
    expect(antigravityIdentity(dir)).toEqual({ signedIn: true, email: 'a@b.c', plan: '' })
    expect(engineHomeEnv({ cli: 'antigravity', dir, shared: true }, { HOME: '/real' })['HOME']).toBe('/real')
    expect(engineHomeEnv({ cli: 'antigravity', dir, shared: false }, { HOME: '/real' })['HOME']).toBe(dir)
  })
  it('reads agy login --status', () => {
    expect(signInVerdict('antigravity', 0, 'Signed in as a@b.c (Google OAuth).')).toBe(true)
    expect(signInVerdict('antigravity', 1, "Error: not signed in; run 'agy login' to sign in")).toBe(false)
  })
})
