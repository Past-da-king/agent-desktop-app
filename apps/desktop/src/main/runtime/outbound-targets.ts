import type { JsonObject } from '@agent/core'

/**
 * Which tool calls send a message or a file to a person, so the claim wrapper guards them. One table: a tool is
 * guarded when its row says the input is a send. Everything else runs untouched.
 */
export interface OutboundTarget {
  /** What the send is aimed at, for the claim key (never a token: only the method, slug or app and tool). */
  target: string
  /** The content that must match for two calls to be the same send. */
  content: unknown
  /** Reads the provider's answer: the receipt to return on a retry, a definite failure, or unknown. */
  outcome(result: string): SendOutcome
}

export type SendOutcome = { state: 'sent'; result: string } | { state: 'failed' } | { state: 'unknown' }

const SLACK_SEND = /^https:\/\/slack\.com\/api\/(chat\.postMessage|chat\.scheduleMessage|files\.completeUploadExternal|files\.upload)(?:\?|$)/i
/** Mail and chat APIs a page or a script can call directly with a token: Gmail and Microsoft Graph sends. */
const API_SEND = /^https:\/\/(?:(?:gmail|www)\.googleapis\.com\/(?:upload\/)?gmail\/v1\/users\/[^/?#]+\/(?:messages|drafts)\/send|graph\.microsoft\.com\/(?:v1\.0|beta)\/(?:me|users\/[^/?#]+)\/(?:sendMail|messages\/[^/?#]+\/(?:send|reply|replyAll|forward))|graph\.microsoft\.com\/(?:v1\.0|beta)\/(?:chats\/[^/?#]+|teams\/[^/?#]+\/channels\/[^/?#]+)\/messages(?:\/[^/?#]+\/replies)?)(?:[?#]|$)/i
/** The same endpoints anywhere in a script's text (browser_eval): a script that calls one is a send. */
const SCRIPT_SEND = /slack\.com\/api\/(?:chat\.postMessage|chat\.scheduleMessage|files\.completeUploadExternal|files\.upload)|googleapis\.com\/(?:upload\/)?gmail\/v1\/users\/[^'"`\s]*\/(?:messages|drafts)\/send|graph\.microsoft\.com\/[^'"`\s]*\/(?:sendMail|send|reply|replyAll|forward|messages)\b/i

/** Composio toolkits that reach people, and the action words that send. Reads (GET, LIST, FETCH...) never match. */
const MESSAGE_TOOLKITS = /^(?:GMAIL|OUTLOOK|MICROSOFTOUTLOOK|MICROSOFT_OUTLOOK|SLACK|SLACKBOT|MICROSOFT_TEAMS|TEAMS|WHATSAPP|TELEGRAM|DISCORD|DISCORDBOT|LINKEDIN|TWITTER|FACEBOOK|INSTAGRAM|REDDIT)_/
const SEND_WORD = /_(?:SENDS?|REPL(?:Y|IES)|FORWARDS?|POSTS?|PUBLISH(?:ES)?|SCHEDULES?|CREATE_POST|CREATE_COMMENT|COMMENTS?|UPLOADS?)(?:_|$)/
const READ_WORD = /_(?:GET|LIST|FETCH|SEARCH|FIND|READ|RETRIEVE)(?:_|$)/

/** Learned-app tools that always count as sends (app name, tool name), lower case, even without a store to ask. */
const LEARNED_SENDS: ReadonlyArray<readonly [string, string]> = [['slack files', 'send_file']]

export function isComposioSend(slug: string): boolean {
  const up = slug.toUpperCase()
  return MESSAGE_TOOLKITS.test(up) && SEND_WORD.test(up) && !READ_WORD.test(up)
}

/** What the table may ask the app: whether a learned tool sends (tools/webapps.ts learnedSends, the approval rule). */
export interface TargetLookup {
  learnedSends?(app: string, tool: string): boolean
}

/** The guarded send this call stands for, or null when it is not a send. */
export function outboundTarget(tool: string, input: JsonObject, lookup: TargetLookup = {}): OutboundTarget | null {
  if (tool === 'device_tool') {
    // A tool run on another device for this brain: the same send as running it here, so the same claim.
    const args = typeof input['args'] === 'object' && input['args'] !== null && !Array.isArray(input['args']) ? input['args'] as JsonObject : {}
    const name = typeof input['tool'] === 'string' ? input['tool'].trim() : ''
    const inner = name === 'device_tool' ? null : outboundTarget(name, args, lookup)
    return inner === null ? null : { ...inner, outcome: (result) => inner.outcome(result.replace(/^On [^\n]*?: /, '')) }
  }
  if (tool === 'browser_fetch') {
    const url = typeof input['url'] === 'string' ? input['url'] : ''
    if (String(input['method'] ?? 'GET').toUpperCase() !== 'POST') return null
    const method = SLACK_SEND.exec(url)?.[1]
    if (method !== undefined) return { target: 'slack:' + method.toLowerCase(), content: input['body'] ?? '', outcome: (result) => slackOutcome(method.toLowerCase(), httpBody(result)) }
    if (!API_SEND.test(url)) return null
    return { target: 'api:' + url.split(/[?#]/)[0]!.toLowerCase(), content: input['body'] ?? '', outcome: apiOutcome }
  }
  if (tool === 'browser_eval') {
    const js = typeof input['js'] === 'string' ? input['js'] : ''
    if (!SCRIPT_SEND.test(js)) return null
    return { target: 'script:' + (SCRIPT_SEND.exec(js)?.[0] ?? '').toLowerCase(), content: js, outcome: scriptOutcome }
  }
  if (tool === 'apps_run') {
    const slug = String(input['slug'] ?? '')
    if (!isComposioSend(slug)) return null
    return { target: 'composio:' + slug.toUpperCase() + ':' + String(input['account'] ?? ''), content: input['arguments'] ?? {}, outcome: composioOutcome }
  }
  if (tool === 'webapp_run' || tool === 'webapp_test') {
    const app = String(input['app'] ?? '').trim().toLowerCase()
    const name = String(input['tool'] ?? '').trim().toLowerCase()
    if (!LEARNED_SENDS.some(([a, t]) => a === app && t === name) && lookup.learnedSends?.(app, name) !== true) return null
    return { target: 'learned:' + app + ':' + name, content: input['args'] ?? {}, outcome: learnedOutcome }
  }
  return null
}

/** The response body browser_fetch prints after its "Body (...):" line. */
function httpBody(result: string): string {
  return result.match(/\nBody(?: \([^\n]*\))?:\n([\s\S]*)$/)?.[1]?.trim() ?? ''
}

/** The HTTP status browser_fetch prints on its second line, or 0. */
function httpStatus(result: string): number {
  return Number(result.split('\n')[1]?.match(/^(\d{3})\b/)?.[1] ?? 0)
}

/**
 * A tool that refused before it reached the provider (no key, wrong account, the person declined, a missing input):
 * nothing went out, so the claim is released for a later try. Anything else that is not a receipt stays unknown.
 */
const NOT_ATTEMPTED = /^(?:Send held\b|DECLINED\b|The person declined\b|Not allowed\b|Missing input\b|Pass the\b|Unknown [^\n]* account\b|Your profile\b|These actions belong\b|Could not check which accounts\b|No (?:Composio|apps)\b|Unknown tool\b|Unknown app\b|No learned app\b|No saved app\b|args must be\b|No tool\b|Devices is off\b|Name the tool\b)/

function parse(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function slackOutcome(method: string, body: string): SendOutcome {
  const json = parse(body)
  if (json === null) return { state: 'unknown' }
  // Slack answers ok:false only when it did not accept the call: a definite failure that may be retried.
  if (json['ok'] === false) return { state: 'failed' }
  if (json['ok'] !== true) return { state: 'unknown' }
  if (method === 'chat.postmessage' && typeof json['ts'] === 'string' && /^\d+\.\d+$/.test(json['ts'])) return { state: 'sent', result: json['ts'] }
  if (method === 'chat.schedulemessage' && typeof json['scheduled_message_id'] === 'string') return { state: 'sent', result: json['scheduled_message_id'] }
  const files = Array.isArray(json['files']) ? json['files'] : json['file'] !== undefined ? [json['file']] : []
  const ids = files.map((file) => typeof file === 'object' && file !== null ? (file as Record<string, unknown>)['id'] : undefined).filter((id): id is string => typeof id === 'string')
  return ids.length > 0 ? { state: 'sent', result: ids.join(',') } : { state: 'unknown' }
}

function composioOutcome(result: string): SendOutcome {
  let json = parse(result.trim())
  if (json === null) return NOT_ATTEMPTED.test(result.trim()) ? { state: 'failed' } : { state: 'unknown' }
  // The batch shape (data.results[0].response) carries the provider's own answer one level down.
  const batch = typeof json['data'] === 'object' && json['data'] !== null ? (json['data'] as Record<string, unknown>)['results'] : undefined
  if (Array.isArray(batch) && batch.length === 1 && typeof batch[0] === 'object' && batch[0] !== null) {
    const response = (batch[0] as Record<string, unknown>)['response']
    if (typeof response === 'object' && response !== null && !Array.isArray(response)) json = response as Record<string, unknown>
  }
  if (json['successful'] === false || json['successfull'] === false) return { state: 'failed' }
  if (json['successful'] !== true && json['successfull'] !== true) return { state: 'unknown' }
  const data = typeof json['data'] === 'object' && json['data'] !== null ? json['data'] as Record<string, unknown> : {}
  const inner = typeof data['response_data'] === 'object' && data['response_data'] !== null ? data['response_data'] as Record<string, unknown> : data
  const id = ['id', 'ts', 'messageId', 'message_id', 'threadId'].map((k) => inner[k] ?? data[k]).find((v) => typeof v === 'string' && v !== '')
  return { state: 'sent', result: typeof id === 'string' ? id : 'sent' }
}

function learnedOutcome(result: string): SendOutcome {
  // The learned app answers with a JSON object, sometimes after a short label line: read the first object.
  const start = result.indexOf('{')
  if (NOT_ATTEMPTED.test(result.trim())) return { state: 'failed' }
  const json = start < 0 ? null : parse(result.slice(start, result.lastIndexOf('}') + 1))
  if (json === null) return { state: 'unknown' }
  if (json['ok'] === false) return { state: 'failed' }
  const permalink = json['permalink']
  if (typeof permalink === 'string' && /^https:\/\/[^/]+\.slack\.com\//.test(permalink)) return { state: 'sent', result: permalink }
  const file = json['file_id'] ?? json['fileId'] ?? json['ts']
  return json['ok'] === true ? { state: 'sent', result: typeof file === 'string' ? file : 'sent' } : { state: 'unknown' }
}

/** Gmail and Graph answers: a 2xx with an id is the receipt (Graph sendMail answers 202 with no body). */
function apiOutcome(result: string): SendOutcome {
  const status = httpStatus(result)
  if (status >= 400 && status < 500) return { state: 'failed' }
  if (status < 200 || status >= 300) return { state: 'unknown' }
  const json = parse(httpBody(result))
  const id = json === null ? undefined : json['id']
  return { state: 'sent', result: typeof id === 'string' && id !== '' ? id : String(status) }
}

/** A script's own value: a Slack ok with a ts, or a mail id, is a receipt; ok:false is a definite failure. */
function scriptOutcome(result: string): SendOutcome {
  if (/"ok"\s*:\s*false/.test(result) && !/"ok"\s*:\s*true/.test(result)) return { state: 'failed' }
  const ts = /"ok"\s*:\s*true/.test(result) ? result.match(/"ts"\s*:\s*"(\d+\.\d+)"/)?.[1] : undefined
  if (ts !== undefined) return { state: 'sent', result: ts }
  const id = result.match(/"(?:id|threadId)"\s*:\s*"([A-Za-z0-9_-]{8,})"/)?.[1]
  return id === undefined ? { state: 'unknown' } : { state: 'sent', result: id }
}
