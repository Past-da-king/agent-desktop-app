/**
 * vault_use_card: the one way a payment card in the Vault is used (docs/vault-card-gate.md).
 *
 * The agent names the card, the fields, the merchant, the exact amount and what it is for, and the few tool calls
 * that use it. The app asks Ayanda's enrolled phone; he sees the charge on a slide-up sheet and confirms with his
 * fingerprint; the phone's Keystore key signs that exact charge. Only after the signature checks out are the calls
 * run, inside a grant that lets each approved field out once and ends when this tool returns or the 120 s run out.
 * No approval card is raised, so no card answer can stand in for him.
 */
import { schema, str, strList, type JsonObject, type Tool, type ToolContext } from '@agent/core'

import { gateGrants, isPaymentCard, validatePayment, type GateGrant, type GatePhone, type VaultGate } from '../vault/card-gate'
import type { VaultStore } from '../vault/store'

/** The tools a grant may run: they type, fill or send a value. Nothing that stores it (worker keys, files, page fixes). */
export const CARD_CALL_TOOLS: ReadonlySet<string> = new Set([
  'browser_act',
  'browser_type',
  'browser_eval',
  'browser_fetch',
  'web_fetch',
  'vault_fill',
  'apps_run',
  'webapp_run',
  'webapp_test',
  'shell_run',
  'run_code',
  'screen_act',
  'browser_guide',
  'screen_guide',
])
export const MAX_CARD_CALLS = 8

export interface VaultCardToolDeps {
  vault: VaultStore
  /** Asks his phone (null when there is none here: every card use is refused). */
  gate: () => VaultGate | null
  /** The final, guarded tools of this toolset, for the calls run under the grant. */
  tools: () => Tool[]
  now?: () => number
}

export function vaultCardTool(deps: VaultCardToolDeps): Tool {
  const now = deps.now ?? Date.now
  return {
    spec: {
      name: 'vault_use_card',
      description:
        "Use a payment card from the Vault (an item tagged payment-card or ask-every-time) for ONE charge. Ayanda confirms that exact merchant, amount and purpose with his fingerprint on his phone; nothing else can approve it, and {{vault:card.field}} placeholders refuse everywhere else. Give the calls that use it (browser_act, browser_type, browser_eval, browser_fetch, vault_fill, apps_run, webapp_run, shell_run, run_code, screen_act, guides): they run straight after his yes, within 120 seconds, and each approved field resolves once. If his phone is offline the use is refused and he is told.",
      schema: schema(['item', 'fields', 'merchant', 'amount', 'currency', 'purpose', 'calls'], {
        item: str('The card item: its ref, id or exact name'),
        fields: strList('The card fields the calls use, e.g. ["number", "expiry", "cvv"]'),
        merchant: str('Who is paid, as the checkout shows it'),
        amount: str('The exact amount, e.g. 149.00'),
        currency: str('Three-letter currency code, e.g. ZAR'),
        purpose: str('What the charge is for, one line he will read on his phone'),
        calls: {
          type: 'array',
          description: `Up to ${MAX_CARD_CALLS} tool calls run under the approval, in order: {tool, input}. Use {{vault:REF.field}} in their input.`,
          items: { type: 'object', properties: { tool: { type: 'string' }, input: { type: 'object' } }, required: ['tool', 'input'] },
        } as JsonObject,
      }),
    },
    run: async (input, ctx) => {
      const vault = deps.vault
      const found = vault.find(text(input['item']), ctx.profile)
      if ('error' in found) return found.error
      const item = found.item
      if (!vault.gated(item.id) || !isPaymentCard(item)) return `${item.ref} is not a locked payment card. Use it with {{vault:${item.ref}}} as usual.`
      const fields = Array.isArray(input['fields']) ? [...new Set((input['fields'] as unknown[]).filter((f): f is string => typeof f === 'string').map((f) => f.trim()).filter((f) => f !== ''))] : []
      const use = { merchant: text(input['merchant']).trim(), amount: text(input['amount']).trim(), currency: text(input['currency']).trim().toUpperCase(), purpose: text(input['purpose']).trim(), fields }
      const invalid = validatePayment(use)
      if (invalid !== null) return `Not asked: ${invalid}`
      const missing = fields.filter((f) => item.values[f] === undefined && !(f === 'username' && item.username !== ''))
      if (missing.length > 0) return `Not asked: ${item.ref} has no field ${missing.join(', ')}; it has ${Object.keys(item.values).join(', ')}.`
      const calls = checkCalls(input['calls'], deps.tools())
      if ('error' in calls) return `Not asked: ${calls.error}`
      const gate = deps.gate()
      if (gate === null) return 'Refused: no phone confirmation is available here. The card was not used.'
      const requester = `${ctx.owner ?? ctx.agentLabel}${ctx.chat === undefined ? '' : ` (chat ${ctx.chat})`}`
      const answer = await gate.confirm(
        { itemId: item.id, itemName: item.name, fields, action: 'vault_use_card', host: hostOfCalls(calls.list), requester, payment: { merchant: use.merchant, amount: use.amount, currency: use.currency, purpose: use.purpose } },
        (title, body) => ctx.notify(title, body),
      )
      if ('error' in answer) return answer.error
      const grant: GateGrant = { entries: [answer.entry], closed: false }
      const expiresAt = answer.entry.expiresAt

      // Any card a call raises under the approval is stamped as this tool's, so only he can answer it (approval-policy).
      const stamp = { tool: 'vault_use_card', input: { item: item.ref, merchant: use.merchant, amount: use.amount, currency: use.currency } }
      const innerCtx: ToolContext = {
        ...ctx,
        approve: (summary, details, scope) => ctx.approve(summary, details, scope, stamp),
        ask: (question, options, card) => ctx.ask(question, options, card, stamp),
      }
      const lines: string[] = []
      try {
        for (const [i, call] of calls.list.entries()) {
          if (now() > expiresAt) {
            lines.push(`${i + 1}. ${call.tool}: not run, the approval expired.`)
            continue
          }
          let result: string
          try {
            result = await gateGrants.run(grant, () => call.run.run(call.input, innerCtx))
          } catch (error) {
            result = `failed: ${error instanceof Error ? error.message : String(error)}`
          }
          lines.push(`${i + 1}. ${call.tool}: ${result}`)
        }
      } finally {
        grant.closed = true
      }
      return `He confirmed ${use.currency} ${use.amount} to ${use.merchant} on his phone. The approval is now closed.\n\n${lines.join('\n\n')}`
    },
  }
}

interface CardCall {
  tool: string
  input: JsonObject
  run: Tool
}

function checkCalls(raw: unknown, tools: Tool[]): { list: CardCall[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'calls lists the tool calls that use the card.' }
  if (raw.length > MAX_CARD_CALLS) return { error: `at most ${MAX_CARD_CALLS} calls.` }
  const list: CardCall[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { error: 'each call is {tool, input}.' }
    const call = entry as Record<string, unknown>
    const name = text(call['tool']).trim()
    const input = call['input']
    if (!CARD_CALL_TOOLS.has(name)) return { error: `${name || 'that tool'} may not use a card (allowed: ${[...CARD_CALL_TOOLS].join(', ')}).` }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return { error: `the input of ${name} is an object.` }
    // A call meant for another device is filled there, from its own vault: a card never leaves this one.
    const device = (input as Record<string, unknown>)['device']
    if (typeof device === 'string' && device.trim() !== '') return { error: 'a card call runs here, not on another device.' }
    const tool = tools.find((t) => t.spec.name === name)
    if (tool === undefined) return { error: `${name} is not available here.` }
    list.push({ tool: name, input: input as JsonObject, run: tool })
  }
  return { list }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function hostOfCalls(list: CardCall[]): string {
  for (const call of list) {
    const url = call.input['url']
    if (typeof url === 'string') {
      try {
        return new URL(url).hostname.toLowerCase()
      } catch {
        // not a url
      }
    }
  }
  return ''
}

/** For callers that hold a hub: adapt it to the gate's phone. */
export function phoneFromHub(hub: { isDeviceOnline(id: string): boolean; call(ref: string, tool: string, args: JsonObject, chat?: string, ctx?: ToolContext): Promise<{ ok: boolean; state: 'done' | 'failed' | 'waiting'; text: string }> }): GatePhone {
  return {
    online: (id) => hub.isDeviceOnline(id),
    call: (id, tool, args) => hub.call(id, tool, args),
  }
}
