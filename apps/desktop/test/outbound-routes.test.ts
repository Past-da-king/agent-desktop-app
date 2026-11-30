/**
 * Every route an agent can send through meets the one claim (30 Nov 2026): a device_tool run on another device, a
 * script in the page (browser_eval), a Gmail or Graph API call, any learned tool that sends, Composio slugs worded
 * SENDS_ or UPLOAD_, run_script's inner calls, and a helper's run (bound to the request it was started for). A send
 * that never reached the provider (declined, refused) does not block a later try.
 */
import { describe, expect, it, vi } from 'vitest'
import { scriptTools, type Tool, type ToolContext } from '@agent/core'

vi.mock('../src/main/devices/service', () => ({ getDevicesService: () => null }))
import { OutboundClaims } from '../src/main/runtime/outbound-claims'
import { withOutboundClaims } from '../src/main/runtime/outbound-dispatch'
import { isComposioSend, outboundTarget } from '../src/main/runtime/outbound-targets'

/** One authority shared by every "brain" in a test, the way a server node serves them all. */
function authority() {
  const dir = ':memory:'
  const claims = new OutboundClaims(dir)
  return {
    outboundCall: async (method: 'outbound.claim' | 'outbound.report', args: unknown[]) =>
      method === 'outbound.claim' ? claims.claim(String(args[0]), 'brain') : claims.finish(String(args[0]), 'brain', args[1] as never),
  }
}

const fake = (name: string, answer: (input: Record<string, unknown>) => string | Promise<string>): Tool & { runs: () => number } => {
  let runs = 0
  return {
    spec: { name, description: '', schema: { type: 'object', properties: {} } },
    run: async (input) => { runs++; await new Promise((resolve) => setTimeout(resolve, 30)); return answer(input) },
    runs: () => runs,
  }
}

const ctx = { requestId: 'req-1', agentLabel: 'main' } as ToolContext
const mail = { slug: 'GMAIL_SEND_EMAIL', account: 'gmail_a', arguments: { recipient_email: 'me@example.com', subject: 's', body: 'b' } }
const sent = JSON.stringify({ successful: true, data: { id: 'msg-1' } })

describe('send routes', () => {
  it('a device_tool run of a send is claimed here, the same claim as running it locally', async () => {
    const auth = authority()
    const device = fake('device_tool', () => 'On Phone: ' + sent)
    const local = fake('apps_run', () => sent)
    const [viaDevice, here] = withOutboundClaims([device, local], () => auth)
    const results = await Promise.all([viaDevice!.run({ device: 'Phone', tool: 'apps_run', args: mail }, ctx), here!.run(mail, ctx)])
    expect(device.runs() + local.runs()).toBe(1)
    expect(results.filter((r) => r === 'already_sent: msg-1')).toHaveLength(1)
    expect(outboundTarget('device_tool', { device: 'x', tool: 'notify_user', args: {} })).toBeNull()
  })

  it('a page script that posts to Slack or calls the Gmail send API is a send', async () => {
    const auth = authority()
    const evalTool = fake('browser_eval', () => 'Value: {"ok":true,"channel":"C1","ts":"1764262000.000200"}')
    const [guarded] = withOutboundClaims([evalTool], () => auth)
    const js = "return (await fetch('https://slack.com/api/chat.postMessage', {method:'POST', body: new URLSearchParams({channel:'C1', text:'hi'})})).json()"
    const results = await Promise.all([guarded!.run({ js }, ctx), guarded!.run({ js }, ctx)])
    expect(evalTool.runs()).toBe(1)
    expect(results).toContain('already_sent: 1764262000.000200')
    expect(outboundTarget('browser_eval', { js: "fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {method:'POST'})" })).not.toBeNull()
    expect(outboundTarget('browser_eval', { js: 'return document.title' })).toBeNull()
  })

  it('browser_fetch to the Gmail or Graph send APIs is a send; reads are not', async () => {
    for (const url of ['https://gmail.googleapis.com/gmail/v1/users/me/messages/send', 'https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart', 'https://graph.microsoft.com/v1.0/me/sendMail', 'https://graph.microsoft.com/v1.0/me/messages/AAA/reply', 'https://graph.microsoft.com/v1.0/chats/19:abc/messages']) {
      expect(outboundTarget('browser_fetch', { url, method: 'POST', body: '{}' }), url).not.toBeNull()
    }
    expect(outboundTarget('browser_fetch', { url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages', method: 'GET' })).toBeNull()
    expect(outboundTarget('browser_fetch', { url: 'https://graph.microsoft.com/v1.0/me/messages', method: 'POST' })).toBeNull()
    const graph = outboundTarget('browser_fetch', { url: 'https://graph.microsoft.com/v1.0/me/sendMail', method: 'POST' })!
    expect(graph.outcome('POST https://graph.microsoft.com/v1.0/me/sendMail\n202 Accepted\n\nBody:\n')).toEqual({ state: 'sent', result: '202' })
    expect(graph.outcome('POST x\n400 Bad Request\n\nBody:\n{}')).toEqual({ state: 'failed' })
  })

  it('Composio slugs worded SENDS_, POSTS_, SCHEDULES_ or UPLOAD_ are sends', () => {
    for (const slug of ['SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL', 'SLACK_SCHEDULES_A_MESSAGE_TO_A_CHANNEL_AT_A_SPECIFIED_TIME', 'SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK', 'TELEGRAM_SENDS_MESSAGE', 'OUTLOOK_OUTLOOK_FORWARD_MESSAGE']) {
      expect(isComposioSend(slug), slug).toBe(true)
    }
    for (const slug of ['SLACK_LIST_SCHEDULED_MESSAGES', 'LINKEDIN_GET_POSTS', 'GMAIL_LIST_SEND_AS']) expect(isComposioSend(slug), slug).toBe(false)
  })

  it('every learned tool that sends is claimed, not only Slack files', async () => {
    const auth = authority()
    const run = fake('webapp_run', () => '{"ok":true,"id":"t3_abc"}')
    const lookup = { learnedSends: (app: string, tool: string) => app === 'reddit account' && tool === 'comment' }
    const [guarded] = withOutboundClaims([run], () => auth, lookup)
    const input = { app: 'Reddit account', tool: 'comment', args: { parent: 't3_x', text: 'hi' } }
    const results = await Promise.all([guarded!.run(input, ctx), guarded!.run(input, ctx)])
    expect(run.runs()).toBe(1)
    expect(results.some((r) => r.startsWith('already_sent'))).toBe(true)
    expect(outboundTarget('webapp_run', { app: 'Reddit account', tool: 'my_posts', args: {} }, lookup)).toBeNull()
  })

  it('a declined or refused send leaves the key free for the try after the person says yes', async () => {
    const auth = authority()
    let yes = false
    const tool = fake('apps_run', () => (yes ? sent : 'The person declined, or nobody was around to approve. Not done.'))
    const [guarded] = withOutboundClaims([tool], () => auth)
    expect(await guarded!.run(mail, ctx)).toMatch(/declined/)
    yes = true
    expect(await guarded!.run(mail, ctx)).toBe(sent)
    expect(await guarded!.run(mail, ctx)).toBe('already_sent: msg-1')
    expect(tool.runs()).toBe(2)
  })

  it('a helper run is bound to the request it was started for, so two runs of it send once', async () => {
    const auth = authority()
    const tool = fake('apps_run', () => sent)
    const requestOf = async (c: ToolContext) => (c.owner === 'helper:h1' || c.owner === 'helper:h2' ? 'req-9' : '')
    const [guarded] = withOutboundClaims([tool], () => auth, { requestOf })
    const helper = (id: string) => ({ agentLabel: 'helper', owner: 'helper:' + id }) as ToolContext
    const results = await Promise.all([guarded!.run(mail, helper('h1')), guarded!.run(mail, helper('h2'))])
    expect(tool.runs()).toBe(1)
    expect(results).toContain('already_sent: msg-1')
    expect(await guarded!.run(mail, helper('loose'))).toMatch(/^Send held: this run has no request/)
  })

  it('reads the Gmail id out of Composio\'s batch answer', () => {
    const target = outboundTarget('apps_run', mail)!
    const answer = { successful: true, data: { results: [{ response: { successful: true, data: { id: '1a22be0a84bf5222', threadId: '1a22be0a84bf5222' } }, tool_slug: 'GMAIL_SEND_EMAIL', index: 0 }], total_count: 1 }, error: null }
    expect(target.outcome(JSON.stringify(answer))).toEqual({ state: 'sent', result: '1a22be0a84bf5222' })
    const refused = { successful: true, data: { results: [{ response: { successful: false, error: 'invalid recipient' } }] } }
    expect(target.outcome(JSON.stringify(refused))).toEqual({ state: 'failed' })
  })

  it('run_script inner calls go through the same claim', async () => {
    const auth = authority()
    const tool = fake('apps_run', () => sent)
    const wrapped = withOutboundClaims([tool], () => auth)
    const [script] = scriptTools({ tools: () => wrapped })
    const code = `const a = ${JSON.stringify(mail)}; const r = await Promise.all([tools.apps_run(a), tools.apps_run(a)]); return r`
    const out = await script!.run({ code }, { ...ctx, activity: async () => 0, updateActivity: async () => undefined } as unknown as ToolContext)
    expect(tool.runs()).toBe(1)
    expect(out).toContain('already_sent')
  })
})
