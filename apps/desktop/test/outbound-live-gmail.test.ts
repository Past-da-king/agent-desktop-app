/**
 * Live proof of the send claim with REAL sends (skipped unless AGENT_LIVE_DATA is set). Two brains reach one server
 * node over the real device link, and each runs the app's own apps_run (real Composio, real Gmail) for the same
 * request at once. AGENT_LIVE_DATA is a private copy of a node's connected-apps.json, profiles.json and its Composio
 * secret; AGENT_LIVE_MODE red runs without the claim (the 0.2.152 behaviour), green with it. The mail goes only to
 * AGENT_LIVE_TO from AGENT_LIVE_ACCOUNT; the test prints what each brain got back.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { scriptTools, type Tool, type ToolContext } from '@agent/core'

import { ProfileStore } from '../src/main/apps/profiles'
import { AppsService } from '../src/main/apps/service'
import { ConnectedAppsFile, LearnedStore } from '../src/main/apps/store'
import { Store } from '../src/main/db'
import { hashPass, newPass } from '../src/main/devices/passes'
import { HandlerRegistry } from '../src/main/devices/registry'
import { authorityValue, DevicesService } from '../src/main/devices/service'
import { Uplink } from '../src/main/devices/uplink'
import { withOutboundClaims } from '../src/main/runtime/outbound-dispatch'
import { Secrets } from '../src/main/secrets'
import { appTools } from '../src/main/tools/apps'
import { FileKeyCipher } from '../src/headless/file-cipher'

const DATA = process.env['AGENT_LIVE_DATA'] ?? ''
const MODE = process.env['AGENT_LIVE_MODE'] ?? 'green'
const TO = process.env['AGENT_LIVE_TO'] ?? ''
const ACCOUNT = process.env['AGENT_LIVE_ACCOUNT'] ?? ''
const PROFILE = process.env['AGENT_LIVE_PROFILE'] ?? ''

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done()
})

async function serverNode(brains: Set<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-live-authority-'))
  const store = new Store(join(dir, 'agent.db'))
  const data = new Map<string, string>()
  const service = new DevicesService({
    userData: dir, store,
    secrets: { get: (n) => data.get(n) ?? null, set: (n, v) => void data.set(n, v), delete: (n) => void data.delete(n) },
    registry: new HandlerRegistry(), appVersion: '1.0.0', nodeName: () => 'Authority', platform: 'linux',
    ready: () => true, busy: () => false, rendererDir: join(dir, 'none'), emitWindow: () => undefined, kind: 'server',
    knownPeer: (id) => (brains.has(id) ? ['brain', 'hands'] : null),
  })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => service.stop())
  await service.start()
  let status = service.status()
  for (let attempt = 0; attempt < 5 && !status.running; attempt += 1) {
    await service.configure({ listen: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 30000) })
    status = await service.setEnabled(true)
  }
  return { service, base: `https://127.0.0.1:${status.port}`, fp: status.fp }
}

async function link(server: Awaited<ReturnType<typeof serverNode>>, id: string) {
  const pass = newPass()
  server.service.passTable().set(id, hashPass(pass))
  const serverId = server.service.identity.nodeId
  const uplink = new Uplink({
    target: () => ({ id: serverId, urls: [server.base], fp: server.fp }), pass: () => pass,
    facts: () => ({ name: id, kind: 'desktop', platform: 'windows', appVersion: '1.0.0', screen: { width: 0, height: 0 }, canOpenLinks: false, canReceiveFiles: false, fingerprint: '', urls: [] }) as never,
    runTool: async () => ({ ok: false, error: 'none' }) as never,
  })
  uplink.start()
  cleanups.push(() => uplink.stop())
  for (let i = 0; i < 100 && uplink.target === null; i++) await new Promise((resolve) => setTimeout(resolve, 30))
  expect(uplink.target).toBe(serverId)
  return { outboundCall: async (method: 'outbound.claim' | 'outbound.report', args: unknown[]) => authorityValue(await uplink.rpcCall(method, args, 5000), uplink.target) }
}

/** The app's own apps_run over the copied node data: the real Composio backend and account rules. */
function realAppsRun(): Tool {
  const secrets = new Secrets(join(DATA, 'secrets'), new FileKeyCipher(join(DATA, 'secrets.key')))
  const apps = new AppsService({
    secrets: secrets as never,
    file: new ConnectedAppsFile(join(DATA, 'connected-apps.json')),
    learned: new LearnedStore(join(DATA, 'learned-apps.json')),
    profiles: new ProfileStore(join(DATA, 'profiles.json')),
    openExternal: async () => undefined,
  })
  const tool = appTools(apps).find((t) => t.spec.name === 'apps_run')
  if (tool === undefined) throw new Error('no apps_run')
  return tool
}

function context(requestId: string, owner?: string): ToolContext {
  return {
    agentLabel: owner === undefined ? 'main' : 'helper', requestId, profile: PROFILE, ...(owner === undefined ? {} : { owner }),
    activity: async () => 0, updateActivity: async () => undefined,
    // The person asked for these test sends to his own address (the brief), so the account rule's card is a yes.
    approve: async () => true, ask: async () => null,
  } as unknown as ToolContext
}

describe.skipIf(DATA === '' || TO === '' || ACCOUNT === '')('live: one Gmail send from two brains', () => {
  it(`${MODE}: two brains fire the same send`, async () => {
    const stamp = new Date().toISOString()
    const server = await serverNode(new Set(['dev_brain_a', 'dev_brain_b']))
    const a = await link(server, 'dev_brain_a')
    const b = await link(server, 'dev_brain_b')
    const raw = realAppsRun()
    const input = { slug: 'GMAIL_SEND_EMAIL', account: ACCOUNT, arguments: { recipient_email: TO, subject: `Send lock proof ${stamp} ${MODE} two brains`, body: `Send lock proof, ${MODE}: two brains sent this same message at once for one request.` } }
    const request = 'live-proof-' + stamp
    const [onA] = MODE === 'red' ? [raw] : withOutboundClaims([raw], () => a)
    const [onB] = MODE === 'red' ? [raw] : withOutboundClaims([raw], () => b)
    const results = await Promise.all([onA!.run(input, context(request)), onB!.run(input, context(request))])
    console.log(`LIVE ${MODE} two-brains: ` + JSON.stringify(results.map((r) => r.slice(0, 300))))

    if (MODE !== 'red') {
      // run_script on brain A (two inner calls) and a helper bound to the same request on brain B, all at once.
      const scriptInput = { ...input, arguments: { ...input.arguments, subject: `Send lock proof ${stamp} green run_script and helper`, body: 'Send lock proof, green: run_script (two inner calls) on one brain and a helper run on the other, same request.' } }
      const requestOf = async () => request
      const [helperB] = withOutboundClaims([raw], () => b, { requestOf })
      const [scriptA] = scriptTools({ tools: () => withOutboundClaims([raw], () => a) })
      const code = `const a = ${JSON.stringify(scriptInput)}; return await Promise.all([tools.apps_run(a), tools.apps_run(a)])`
      const more = await Promise.all([scriptA!.run({ code }, context(request)), helperB!.run(scriptInput, context('', 'helper:live-proof'))])
      console.log('LIVE green run_script+helper: ' + JSON.stringify(more.map((r) => r.slice(0, 600))))
    }
  }, 120_000)
})
