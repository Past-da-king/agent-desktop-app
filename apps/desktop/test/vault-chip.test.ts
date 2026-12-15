/**
 * The Vault chip's pure half: reading a Vault ref out of a line of chat and naming it.
 *
 * A ref reaches him in two spellings: the label a redaction leaves (`[vault:ref]`, `[vault:ref.field]`) and the form an
 * agent writes (the same ref inside double braces). Both must read as the item, never as raw text, so ui/Markdown.tsx
 * splits a line on it and ui/VaultChip.tsx draws one. The value is never part of any of this.
 */
import type { VaultItemMeta } from '@agent/core'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { parseVaultToken, splitVaultTokens, vaultChipLabel, vaultItemFor } from '../src/renderer/lib/vaultChip'
import { Markdown } from '../src/renderer/ui/Markdown'

/**
 * The form an agent writes. Built from parts: written out it would be resolved as a real Vault ref by the app's own
 * placeholder reader before this test ever ran.
 */
const agentWrites = (inner: string): string => `{${'{vault:'}${inner}}}`

function item(over: Partial<VaultItemMeta> & { name: string; ref: string }): VaultItemMeta {
  return {
    id: 'v_000001',
    name: over.name,
    ref: over.ref,
    kind: 'api_key',
    username: '',
    url: '',
    hosts: [],
    notes: '',
    tags: [],
    profile: '',
    fields: ['key'],
    revealable: false,
    source: '',
    createdAt: 0,
    updatedAt: 0,
    lastUsedAt: 0,
    useCount: 0,
    revealCount: 0,
    ...over,
  }
}

const claude = item({ id: 'v_000001', name: 'Claude key', ref: 'claude-account', kind: 'token', fields: ['token'] })
const login = item({ id: 'v_000002', name: 'Example site login', ref: 'example-login', kind: 'login', fields: ['password'] })
const groq = item({ id: 'v_000003', name: 'Groq API key', ref: 'groq-api', kind: 'api_key', fields: ['key'] })
/** A name with no space in it, which is the only kind of name a ref can carry. */
const anthropic = item({ id: 'v_000004', name: 'Anthropic', ref: 'anthropic-key', kind: 'api_key', fields: ['key'] })
const items = [claude, login, groq, anthropic]

describe('a Vault ref in a line of chat', () => {
  it('reads the bare label a redaction leaves', () => {
    expect(parseVaultToken('[vault:claude-account]')).toEqual({ raw: '[vault:claude-account]', text: 'claude-account', ref: 'claude-account', field: null })
  })

  it('reads a field after the ref', () => {
    expect(parseVaultToken('[vault:github-main.token]')).toEqual({ raw: '[vault:github-main.token]', text: 'github-main.token', ref: 'github-main', field: 'token' })
    expect(parseVaultToken(`use ${'[vault:example-login.password]'} now`)?.field).toBe('password')
  })

  it('reads the double-braced form an agent writes', () => {
    expect(parseVaultToken(agentWrites('groq-api'))).toEqual({ raw: agentWrites('groq-api'), text: 'groq-api', ref: 'groq-api', field: null })
    expect(parseVaultToken(agentWrites('groq-api.key'))?.field).toBe('key')
  })

  it('leaves an ordinary bracket in prose alone', () => {
    expect(parseVaultToken('see [the docs] and [vault: notes] for more')).toBeNull()
    expect(parseVaultToken('[vault:]')).toBeNull()
    expect(parseVaultToken('nothing here')).toBeNull()
    expect(parseVaultToken('')).toBeNull()
  })

  it('splits a line into text and refs without losing a word of it', () => {
    const line = `The key is ${'[vault:claude-account]'} on that machine, and ${agentWrites('groq-api.key')} here.`
    const spans = splitVaultTokens(line)
    expect(spans.map((span) => span.kind)).toEqual(['text', 'vault', 'text', 'vault', 'text'])
    expect(spans.map((span) => (span.kind === 'text' ? span.text : span.token.ref))).toEqual([
      'The key is ',
      'claude-account',
      ' on that machine, and ',
      'groq-api',
      ' here.',
    ])
    const rebuilt = spans.map((span) => (span.kind === 'text' ? span.text : span.token.raw)).join('')
    expect(rebuilt).toBe(line)
  })

  it('comes back as one run of text when the line has no ref', () => {
    expect(splitVaultTokens('just words, no ref')).toEqual([{ kind: 'text', text: 'just words, no ref' }])
    expect(splitVaultTokens('')).toEqual([{ kind: 'text', text: '' }])
  })
})

describe('which item a ref means', () => {
  it('finds it by ref, by id and by its exact name', () => {
    expect(vaultItemFor(items, parseVaultToken('[vault:claude-account]')!)?.id).toBe('v_000001')
    expect(vaultItemFor(items, parseVaultToken('[vault:v_000002]')!)?.id).toBe('v_000002')
    expect(vaultItemFor(items, parseVaultToken('[vault:Anthropic]')!)?.id).toBe('v_000004')
  })

  it('falls back to the ref when the ref carried a field', () => {
    expect(vaultItemFor(items, parseVaultToken('[vault:example-login.password]')!)?.id).toBe('v_000002')
  })

  it('takes a single partial match and refuses a doubtful one', () => {
    expect(vaultItemFor(items, parseVaultToken('[vault:groq]')!)?.id).toBe('v_000003')
    expect(vaultItemFor(items, parseVaultToken('[vault:example]')!)?.id).toBe('v_000002')
    expect(vaultItemFor([claude, login], parseVaultToken('[vault:e]')!)).toBeNull()
    expect(vaultItemFor(items, parseVaultToken('[vault:not-there]')!)).toBeNull()
  })
})

describe('what a chip says', () => {
  it("shows the item's name, never a value", () => {
    expect(vaultChipLabel(claude, parseVaultToken('[vault:claude-account]')!)).toBe('Claude key')
  })

  it('adds the field only when it is not the main one', () => {
    expect(vaultChipLabel(groq, parseVaultToken('[vault:groq-api.key]')!)).toBe('Groq API key')
    expect(vaultChipLabel(claude, parseVaultToken('[vault:claude-account.secret]')!)).toBe('Claude key - secret')
  })

  it('shows the ref itself when the item is gone or not read yet', () => {
    expect(vaultChipLabel(null, parseVaultToken('[vault:claude-account]')!)).toBe('claude-account')
    expect(vaultChipLabel(null, parseVaultToken('[vault:claude-account.token]')!)).toBe('claude-account - token')
  })
})

describe('a ref in a chat message', () => {
  const draw = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }))

  it('is drawn as a chip, with none of the brackets left showing', () => {
    const html = draw(`The key is ${'[vault:claude-account]'} on that machine.`)
    expect(html).toContain('vc-chip')
    expect(html).toContain('claude-account')
    expect(html).not.toContain('[vault:')
    expect(html).toContain('The key is')
    expect(html).toContain(' on that machine.')
  })

  it('keeps Vault chips inside formatted list text, headings and code blocks', () => {
    const field = agentWrites('example-login.password')
    const html = draw(['# ' + field, '- **' + field + '**', '1. `' + field + '`',
      '[Login ' + field + '](https://example.com)', '```text', field, '```'].join('\n'))
    expect(html.match(/class="vc-chip"/g)).toHaveLength(5)
    expect(html).toContain('<b><span')
    expect(html).toContain('<code><span')
    expect(html).not.toContain('vault:')
  })

  it('does not disturb the markdown around it', () => {
    const html = draw(`**Bold** and ${agentWrites('groq-api.key')} and ${'`code`'}`)
    expect(html).toContain('<b>Bold</b>')
    expect(html).toContain('vc-chip')
    expect(html).toContain('<code>code</code>')
    expect(html).not.toContain('vault:')
  })
})
