/**
 * The vault guard: wraps every tool an agent has (toolset.ts), on the computer and on a headless node alike, so
 *
 *   - `{{vault:ref}}` / `{{vault:ref.field}}` in a tool's input is put in at the last moment, inside the app, for the
 *     tools that send or type things (fetch, page fields, a worker's key, a file, an app call). A shell command gets
 *     it as an environment variable instead (shell.ts), run_code as a literal in its scratch file (code.ts);
 *   - every vault value is taken out of what comes back (the result the model reads, the activity line, the run
 *     record the chat row keeps, approval cards and questions), shown as [vault:ref];
 *   - a call meant for another device (`device`) is passed on untouched: that device fills it from its own vault, so a
 *     value never travels to a phone.
 *
 * vault_reveal is the one tool whose result is not scrubbed: the person approved it (or the item allows it). The
 * row store scrubs it again before anything is written down (vault/redact.ts), so it is not kept.
 */
import type { JsonObject, Tool, ToolContext } from '@agent/core'

import { recordRun, takeRun, type ToolRun } from '../tools/run-capture'
import { VAULT_PLACEHOLDER } from '@agent/core'

import { SECRET_STORE_REFUSAL, touchesSecretStore, gateGrants, grantCovers, currentGrant, isPaymentCard, type GateGrant, type GrantEntry, type VaultGate } from './card-gate'
import { fillInput, hasPlaceholder, vaultRuns, type VaultResolved, type VaultRun } from './placeholders'
import { formsOf, isSecretField, isVaultTombstone, type VaultStore } from './store'

/** Tools whose text input may carry placeholders, filled in before the tool sees it. */
export const VAULT_FILL_TOOLS: ReadonlySet<string> = new Set([
  'browser_fetch',
  'web_fetch',
  'browser_act',
  'browser_type',
  'browser_eval',
  'browser_fix',
  'worker_secret_set',
  'files_write',
  'apps_run',
  'webapp_run',
  'webapp_test',
  'browser_guide',
  // The screen guide's clipboard fill: a {{vault:REF}} value is pasted by him, never shown.
  'screen_guide',
  // screen_act types text into another program: a vault [vault:vercel-recovery-past952.token] is filled in before the tool sees it.
  'screen_act',
])

/** Tools that fill placeholders themselves (they need the value where only they know the shell or language). */
export const VAULT_SELF_TOOLS: ReadonlySet<string> = new Set(['shell_run', 'run_code'])

/** Results these tools give are the value on purpose. */
const UNSCRUBBED: ReadonlySet<string> = new Set(['vault_reveal'])

const wrapped = new WeakSet<Tool>()

export function envNameFor(ref: string, field: string): string {
  return `VAULT_${ref}_${field}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 120)
}

/** The resolver a tool call gets: items visible to its profile only; each use is counted. */
export function vaultRunFor(vault: VaultStore, ctx: Pick<ToolContext, 'profile'>, usedForms?: Map<string, string>): VaultRun {
  return {
    env: {},
    wroteValue: false,
    resolve: (raw: string): VaultResolved | { error: string } => {
      const hit = vault.resolve(raw, undefined, ctx.profile)
      if ('error' in hit) return hit
      vault.markUsed(hit.item.id)
      const label = `[vault:${hit.item.ref}]`
      if (usedForms !== undefined && !isVaultTombstone(hit.value) && isSecretField(hit.item.kind, hit.field, isPaymentCard(hit.item))) {
        for (const form of formsOf(hit.value)) usedForms.set(form, label)
      }
      return { value: hit.value, label, env: envNameFor(hit.item.ref, hit.field) }
    },
  }
}

/** The biometric gate the guard asks before a locked item is used (absent: every locked use is refused). */
export interface GuardGate {
  gate?: VaultGate
  /** The page the agent browser shows, for the host on his phone. */
  currentHost?: () => string
}

/** Tools that reach files or run code on this computer: never aimed at the app's own secret store. */
const STORE_TOOLS: ReadonlySet<string> = new Set(['shell_run', 'run_code', 'files_read', 'files_write', 'files_list', 'files_find', 'files_move', 'files_delete'])

/** Tools that would keep a value (a worker's key, a file, a page fix): a locked item is never put through them. */
export const KEEPS_VALUE: ReadonlySet<string> = new Set(['worker_secret_set', 'files_write', 'browser_fix'])

export function guardTools(tools: Tool[], vault: VaultStore | undefined, gate: GuardGate = {}): Tool[] {
  if (vault === undefined) return tools
  return tools.map((tool) => guardTool(tool, vault, gate))
}

/** The locked items (and fields) a call would use, worked out before anything resolves. No value is read. */
export function lockedUses(name: string, input: JsonObject, vault: VaultStore, profile: string | undefined): { list: Array<{ itemId: string; name: string; payment: boolean; fields: Set<string> }> } | { error: string } {
  const byItem = new Map<string, { itemId: string; name: string; payment: boolean; fields: Set<string> }>()
  const add = (text: string, field?: string): string | null => {
    const hit = vault.locate(text, field, profile)
    if ('error' in hit) return null // the tool itself says what is wrong
    if (!hit.gated) return null
    const entry = byItem.get(hit.itemId) ?? { itemId: hit.itemId, name: hit.name, payment: hit.payment, fields: new Set<string>() }
    entry.fields.add(hit.field)
    byItem.set(hit.itemId, entry)
    return null
  }
  if (VAULT_FILL_TOOLS.has(name) || VAULT_SELF_TOOLS.has(name) || KEEPS_VALUE.has(name)) {
    for (const text of stringsOf(input)) {
      for (const match of text.matchAll(new RegExp(VAULT_PLACEHOLDER.source, 'g'))) add(match[1]!)
    }
  }
  const item = typeof input['item'] === 'string' ? input['item'] : ''
  const field = typeof input['field'] === 'string' && input['field'].trim() !== '' ? input['field'].trim() : undefined
  if (item.trim() !== '') {
    if (name === 'vault_fill' || name === 'vault_reveal') add(item, field)
    if (name === 'vault_login') {
      add(item, 'password')
      const located = vault.locate(item, 'username', profile)
      if (!('error' in located) && located.gated) add(item, 'username')
    }
  }
  return { list: [...byItem.values()] }
}

function stringsOf(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20) return out
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out, depth + 1)
  else if (value !== null && typeof value === 'object') for (const v of Object.values(value as Record<string, unknown>)) stringsOf(v, out, depth + 1)
  return out
}

function hostIn(input: JsonObject, name: string, current?: () => string): string {
  for (const key of ['url', 'path', 'site']) {
    const raw = input[key]
    if (typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())) {
      try {
        return new URL(raw.trim()).hostname.toLowerCase()
      } catch {
        // not a url
      }
    }
  }
  if (name.startsWith('browser_') || name.startsWith('vault_') || name.startsWith('webapp_')) {
    try {
      const url = current?.() ?? ''
      return url === '' ? '' : new URL(url).hostname.toLowerCase()
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Before a call that would use a locked item: his phone is asked for each locked item not already covered by the
 * grant this call runs in (vault_use_card's). A yes gives a grant for this one call; anything else refuses the call.
 */
async function lockedGrant(name: string, input: JsonObject, ctx: ToolContext, vault: VaultStore, gate: GuardGate): Promise<{ grant: GateGrant | null } | { error: string }> {
  const uses = lockedUses(name, input, vault, ctx.profile)
  if ('error' in uses) return uses
  const now = Date.now()
  const missing = uses.list.map((u) => ({ ...u, fields: new Set([...u.fields].filter((f) => !grantCovers(u.itemId, f, now))) })).filter((u) => u.fields.size > 0)
  if (missing.length === 0) return { grant: null }
  if (KEEPS_VALUE.has(name)) return { error: `Refused: ${missing.map((u) => u.name).join(', ')} needs his fingerprint for each use, so it can never be stored by ${name} (a worker key, a file or a page fix would keep it).` }
  const payment = missing.find((u) => u.payment)
  if (payment !== undefined) return { error: `Refused: ${payment.name} is a payment card. Use it with vault_use_card (merchant, amount, purpose), which asks him on his phone.` }
  if (gate.gate === undefined) return { error: 'Refused: this Vault item needs his fingerprint for each use, and no phone confirmation is available here.' }
  const host = hostIn(input, name, gate.currentHost)
  const requester = `${ctx.owner ?? ctx.agentLabel}${ctx.chat === undefined ? '' : ` (chat ${ctx.chat})`}`
  const entries: GrantEntry[] = [...(currentGrant()?.closed === false ? currentGrant()!.entries : [])]
  for (const use of missing) {
    const answer = await gate.gate.confirm({ itemId: use.itemId, itemName: use.name, fields: [...use.fields], action: name, host, requester }, (title, body) => ctx.notify(title, body))
    if ('error' in answer) return answer
    entries.push(answer.entry)
  }
  return { grant: { entries, closed: false } }
}

export function guardTool(tool: Tool, vault: VaultStore, gate: GuardGate = {}): Tool {
  if (wrapped.has(tool)) return tool
  const name = tool.spec.name
  const guarded: Tool = {
    spec: tool.spec,
    run: async (input, ctx) => {
      const usedForms = new Map<string, string>()
      const scrub = (text: string): string => {
        // A tool that actually used a credential must never echo it, even when it is too short for ambient masking.
        for (const [form, label] of [...usedForms].sort((a, b) => b[0].length - a[0].length)) {
          text = text.split(form).join(label)
        }
        return vault.count() === 0 ? text : vault.redact(text)
      }
      const elsewhere = typeof input['device'] === 'string' && input['device'].trim() !== ''
      const run = vaultRunFor(vault, ctx, usedForms)
      // The biometric lock is asked for HERE, before any value can resolve: a locked item resolves only inside the
      // grant his fingerprint opened for this one call (VaultStore.resolve checks it), never because of words.
      let grant: GateGrant | null = null
      if (!elsewhere && STORE_TOOLS.has(name) && touchesSecretStore(JSON.stringify(input))) return SECRET_STORE_REFUSAL
      if (!elsewhere) {
        const locked = await lockedGrant(name, input, ctx, vault, gate)
        if ('error' in locked) return scrub(locked.error)
        grant = locked.grant
      }
      const inGrant = <T>(fn: () => T): T => (grant === null ? fn() : gateGrants.run(grant, fn))
      let used: JsonObject = input
      if (!elsewhere && VAULT_FILL_TOOLS.has(name)) {
        // A guide step whose value is a Vault item is sensitive: never shown, kept or left on the clipboard.
        const marked = name === 'browser_guide' || name === 'screen_guide' ? markVaultSteps(input) : input
        const filled = inGrant(() => fillInput(marked, run))
        if ('error' in filled) return filled.error
        used = filled.value as JsonObject
      }
      const safeCtx = scrubbedContext(ctx, scrub)
      let result: string
      try {
        result = elsewhere ? await tool.run(used, safeCtx) : await inGrant(() => vaultRuns.run(run, () => tool.run(used, safeCtx)))
      } catch (error) {
        throw new Error(scrub(error instanceof Error ? error.message : String(error)))
      } finally {
        // The record of what ran is the person's copy in the chat row: scrubbed too, and kept on the call's own input.
        const record = takeRun(used) ?? (used === input ? undefined : takeRun(input))
        if (record !== undefined) recordRun(input, scrubRun(record, scrub))
        if (grant !== null) grant.closed = true
      }
      return UNSCRUBBED.has(name) ? result : scrub(result)
    },
  }
  wrapped.add(guarded)
  return guarded
}

/** browser_guide: each step (or the single target) whose value holds a {{vault:...}} placeholder gets sensitive: true. */
export function markVaultSteps(input: JsonObject): JsonObject {
  const mark = (step: unknown): unknown => {
    if (step === null || typeof step !== 'object' || Array.isArray(step)) return step
    const o = step as JsonObject
    return typeof o['value'] === 'string' && hasPlaceholder(o['value']) ? { ...o, sensitive: true } : o
  }
  const top = mark(input) as JsonObject
  return Array.isArray(input['steps']) ? { ...top, steps: input['steps'].map(mark) as JsonObject[] } : top
}

function scrubRun(run: ToolRun, scrub: (text: string) => string): ToolRun {
  return {
    ...run,
    input: scrub(run.input),
    stdout: scrub(run.stdout),
    stderr: scrub(run.stderr),
    ...(run.cwd === undefined ? {} : { cwd: scrub(run.cwd) }),
    ...(run.note === undefined ? {} : { note: scrub(run.note) }),
  }
}

function scrubJson(meta: JsonObject | undefined, scrub: (text: string) => string): JsonObject | undefined {
  if (meta === undefined) return undefined
  try {
    return JSON.parse(scrub(JSON.stringify(meta))) as JsonObject
  } catch {
    return meta
  }
}

/** The context a guarded tool sees: anything it shows the person has vault values taken out. */
function scrubbedContext(ctx: ToolContext, scrub: (text: string) => string): ToolContext {
  return {
    ...ctx,
    activity: (text, meta) => ctx.activity(scrub(text), scrubJson(meta, scrub)),
    updateActivity: (id, text, meta) => ctx.updateActivity(id, scrub(text), scrubJson(meta, scrub)),
    ask: (question, options, card, origin) => ctx.ask(scrub(question), options.map(scrub), scrubJson(card, scrub), origin),
    approve: (summary, details, scope, origin) => ctx.approve(scrub(summary), details === undefined ? undefined : scrub(details), scope, origin),
    notify: (title, body) => ctx.notify(scrub(title), scrub(body)),
  }
}
