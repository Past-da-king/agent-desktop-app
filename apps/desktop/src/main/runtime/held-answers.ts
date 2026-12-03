/**
 * Before an agent asks him a question, the app looks for the answer in what he already has (3 Dec 2026): memory,
 * what he wrote in past chats, and the Vault (names, user names and hosts only, never a value). A fact question with
 * a strong match is not put to him: the agent gets what was found. When that does not answer it, the agent says why
 * in `checked` and the question goes through. Choices and permissions are never held back.
 */
import type { VaultItemMeta } from '@agent/core'

import { listWhere, type DataStore } from './data'
import { rank, terms } from './recall'

const FACT = /\b(what('s| is| are)|which (e-?mail|address|number|account|url|link|folder|file|password|login|key|repo|server)|where('s| is| are| do| can)|do you have|can you (send|share|give)|please (send|share|provide)|(e-?mail address|phone number|contact details|password|log ?in|sign ?in details|credentials|api key|token|username))\b/i
const CHOICE = /^\s*(should|shall|may|can) (i|we)\b|\b(approve|go ahead|proceed|delete|deploy|publish|pay)\b/i
const SECRET = /\b(password|log ?in|sign ?in|credentials?|api key|token|username|account)\b/i
/** Words that say a question is a question and name nothing. */
const FILLER = new Set(['what', 'which', 'where', 'send', 'share', 'give', 'have', 'provide', 'please', 'need', 'use', 'should', 'does', 'did', 'address', 'number', 'details', 'me', 'my', 'you', 'your'])

const CHAT_LOOKBACK_MS = 45 * 86_400_000
const SHOWN = 3

export interface HeldSources {
  store: DataStore
  vault?: { list(profile?: string): VaultItemMeta[] } | undefined
  profile?: string | undefined
  /** The newest of his messages are left out: the job being asked about is not its own answer. */
  now?: number
}

export function isFactQuestion(question: string): boolean {
  return FACT.test(question) && !CHOICE.test(question)
}

function covers(wanted: string[], text: string): number {
  const have = terms(text)
  return wanted.filter((term) => have.has(term)).length
}

function snippet(text: string, wanted: string[]): string {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const best = [...lines].sort((a, b) => covers(wanted, b) - covers(wanted, a))[0] ?? ''
  return best.trim().slice(0, 300)
}

/** What was found that may answer the question; [] when it should simply be asked. */
export async function heldAnswers(question: string, sources: HeldSources): Promise<string[]> {
  if (!isFactQuestion(question)) return []
  const wanted = [...terms(question)].filter((term) => !FILLER.has(term) && term.length > 2)
  if (wanted.length === 0) return []
  const need = Math.max(Math.min(2, wanted.length), Math.ceil(wanted.length * 0.6))
  const out: string[] = []

  const pages = rank(question, await sources.store.list('memory'), 8).filter((page) => covers(wanted, `${page.title} ${page.aliases ?? ''} ${page.topics} ${page.body}`) >= need)
  for (const page of pages.slice(0, SHOWN)) out.push(`Memory "${page.title}" (#${page.id}): ${snippet(page.body, wanted)}`)

  if (SECRET.test(question) && sources.vault !== undefined) {
    const generic = new Set(['password', 'login', 'log', 'sign', 'credentials', 'credential', 'api', 'key', 'token', 'username', 'account'])
    const named = wanted.filter((term) => !generic.has(term))
    const items = sources.vault.list(sources.profile).filter((item) => {
      const have = `${item.name} ${item.ref} ${item.username ?? ''} ${(item.hosts ?? []).join(' ')}`.toLowerCase()
      return named.some((term) => have.includes(term))
    })
    for (const item of items.slice(0, SHOWN)) out.push(`Vault item "${item.name}" (use {{vault:${item.ref}}}${item.username ? `, user name ${item.username}` : ''})`)
  }

  const now = sources.now ?? Date.now()
  const rows = await listWhere(sources.store, 'chat_item', { kind: 'user', since: now - CHAT_LOOKBACK_MS }).catch(() => [])
  const said = rows
    .filter((row) => now - row.createdAt > 5 * 60_000 && !row.meta.includes('"via"') && covers(wanted, row.text) >= need)
    .sort((a, b) => b.createdAt - a.createdAt)
  for (const row of said.slice(0, SHOWN)) out.push(`He wrote on ${new Date(row.createdAt).toISOString().slice(0, 10)}: ${snippet(row.text, wanted)}`)
  return out
}

export function heldRefusal(found: string[]): string {
  return `Not asked: he may already have given you this. Read what was found, and open the page or item if needed:\n${found.map((line) => `- ${line}`).join('\n')}\nIf it truly does not answer your question, call ask_user again with checked: one line saying why.`
}
