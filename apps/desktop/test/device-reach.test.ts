/**
 * The server holds the main chat, yet he talks to the agent as if it were on his PC and his phone (8 Dec 2026). These
 * cover the reach: the PC's tools over its own link out to the server (the server cannot dial it), files both ways,
 * a phone reached through the brain that holds its link, a clear "offline since" instead of a wait, and the prompt
 * telling every agent which devices are there.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type DeviceCommandRow, type DeviceRow, type JsonObject, type Tool, type ToolContext } from '@agent/core'

import { Store } from '../src/main/db'
import { DEFAULT_SHARE, DeviceToolHost } from '../src/main/devices/device-tool-host'
import { TransferEngine } from '../src/main/devices/transfer-engine'
import { makeTransferLink } from '../src/main/devices/transfer-link'
import { DeviceToolHub, DeviceToolRunner, toolPayload } from '../src/main/devices/device-tools'
import { HandlerRegistry } from '../src/main/devices/registry'
import { DevicesService } from '../src/main/devices/service'
import type { DeviceTool } from '../src/main/devices/types'
import { buildSystemPrompt } from '../src/main/runtime/prompt'
import { deviceTools } from '../src/main/tools/devices'
import { facts, startTestHost, type TestHost } from './devices-host'
import { testContext, toolNamed } from './support'
import { waitFor } from '../../../packages/core/test/helpers'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-reach-'))
  dirs.push(dir)
  return dir
}

const noCtx = (signal: AbortSignal): ToolContext => ({ ...testContext(), agentLabel: 'another device', owner: 'device', signal })

function fakeTool(name: string, run: Tool['run'], description = `${name} for tests`): Tool {
  return { spec: { name, description, schema: { type: 'object', properties: {} } }, run }
}

const base = { platform: 'linux', urls: [], fp: '', facts: {}, pairedAt: 1, revoked: false }
/** " on 7 Dec" when the run crosses midnight, as the agent is told. */
function dayNote(at: number): string {
  const d = new Date(at)
  return d.toDateString() === new Date().toDateString() ? '' : ` on ${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}`
}
/** A moment some minutes ago, and how the agent is told it (local HH:MM). */
function minutesAgo(minutes: number): { at: number; hhmm: string } {
  const at = Date.now() - minutes * 60_000
  const d = new Date(at)
  return { at, hhmm: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
}
/** A transfer queue that only records: the node path must never use it. */
function queue(): { calls: string[]; sender: never } {
  const calls: string[] = []
  return { calls, sender: { enqueue: async (path: string, target: string) => { calls.push(target); return { id: 'transfer-1', size: 4 } }, tick: async () => undefined } as never }
}

// ---- the PC's own tools, lent once ----

describe('a computer lends its tools to the brain', () => {
  it('lends moving files and working in its programs, with the description length the brain keeps', () => {
    let shared = { ...DEFAULT_SHARE }
    const long = 'x'.repeat(900)
    const host = new DeviceToolHost({
      tools: () => [fakeTool('files_move', async () => 'moved', long), fakeTool('screen_read', async () => 'a window'), fakeTool('shell_run', async () => 'ran')],
      context: (signal) => noCtx(signal),
      shared: () => shared,
      inbox: tempDir(), ranDir: tempDir(),
    })
    expect(host.catalogue().map((t) => [t.name, t.group])).toEqual([['files_move', 'files'], ['file_send', 'files'], ['file_receive', 'files'], ['receive_file', 'files'], ['transfer_serve', 'files']])
    expect(host.catalogue()[0]?.description).toHaveLength(600)
    // Working in his programs goes with the shell switch: off until he lends it.
    shared = { ...shared, shell: true }
    expect(host.catalogue().map((t) => t.name)).toEqual(['files_move', 'screen_read', 'shell_run', 'file_send', 'file_receive', 'receive_file', 'transfer_serve'])
  })

  it('runs one command once when it arrives over the link and as a synced row', async () => {
    let runs = 0
    const host = new DeviceToolHost({
      tools: () => [fakeTool('files_move', async () => {
        runs += 1
        await new Promise((resolve) => setTimeout(resolve, 50))
        return 'moved'
      })],
      context: (signal) => noCtx(signal),
      shared: () => DEFAULT_SHARE,
      inbox: tempDir(), ranDir: tempDir(),
    })
    const command = { kind: 'tool', id: 'cmd_twice', tool: 'files_move', args: {}, chatId: 'main', deadlineMs: 5000 }
    const [a, b] = await Promise.all([host.run(command), host.run({ ...command })])
    expect(a).toEqual({ ok: true, value: { text: 'moved' } })
    expect(b).toEqual(a)
    expect(await host.run(command)).toEqual(a)
    expect(runs).toBe(1)
    await host.run({ ...command, id: 'cmd_other' })
    expect(runs).toBe(2)
  })

  it('a synced row for the brain this node serves over its link is left to that link; other rows run through the lent tools', async () => {
    const store = new Store(':memory:')
    cleanups.push(() => store.close())
    const ran: unknown[] = []
    let serving: string | null = 'dev_server'
    const runner = new DeviceToolRunner({
      store,
      selfId: () => 'dev_pc',
      tools: () => [],
      lent: async (command) => {
        ran.push(command)
        return { ok: true, value: { text: 'listed C:\\Users' } }
      },
      servingTo: () => serving,
      sweepMs: 60_000,
    })
    const row = await store.upsert('device_command', { id: 'cmd_row', target: 'dev_pc', kind: 'tool', tool: 'files_list', args: JSON.stringify({ path: 'C:\\Users' }), deadlineMs: 5000, status: 'queued', note: '', chat: 'main', brainId: 'dev_server', owner: 'main', expiresAt: Date.now() + 60_000, updatedAt: Date.now() } as Partial<DeviceCommandRow> & { target: string })
    await runner.consider(row)
    expect(ran).toEqual([])
    serving = null
    await runner.consider(row)
    expect(ran).toEqual([toolPayload(row)])
    const done = await store.get('device_command', 'cmd_row')
    expect(done?.status).toBe('done')
    expect(JSON.parse(done?.result ?? 'null')).toEqual({ text: 'listed C:\\Users' })
  })
})

// ---- the brain's side ----

const PC_TOOLS: DeviceTool[] = [
  { name: 'files_list', description: 'List a folder', params: { type: 'object', properties: {} }, group: 'files', readOnly: true },
  { name: 'file_send', description: 'Send a file', params: { type: 'object', properties: {} }, group: 'files', readOnly: true },
  { name: 'file_receive', description: 'Take a file', params: { type: 'object', properties: {} }, group: 'files', readOnly: false },
]

async function hubWith(options: { relayUp?: boolean; lent?: DeviceTool[]; pcSeen?: number; phoneSeen?: number } = {}) {
  const store = new Store(':memory:')
  const host: TestHost = await startTestHost('dev_server')
  const imageDir = join(tempDir(), 'attachments', 'from-devices')
  const now = Date.now()
  await store.upsert('device', { ...base, id: 'dev_server', name: 'impetix', kind: 'server', roles: ['brain'], priority: 0, lastSeen: now })
  await store.upsert('device', { ...base, id: 'dev_pc', name: 'DESKTOP-MSHPVRG', kind: 'desktop', platform: 'windows', roles: ['brain', 'hands'], priority: 1, lastSeen: options.pcSeen ?? now, tools: PC_TOOLS })
  await store.upsert('device', { ...base, id: 'dev_phone', name: 'A35', kind: 'phone', platform: 'android', roles: ['screen'], priority: 5, lastSeen: options.phoneSeen ?? now })
  const notes: string[] = []
  const transfers = queue()
  const hub = new DeviceToolHub({
    store,
    selfId: () => 'dev_server',
    noteBack: (_chat, text) => void notes.push(text),
    transfers: () => transfers.sender,
    imageDir,
    waitMs: 2000,
    tickMs: 60_000,
    ...(options.relayUp === undefined ? {} : { relayUp: () => options.relayUp === true }),
    ...(options.lent === undefined ? {} : { lentCatalogue: () => options.lent ?? [] }),
  })
  hub.attach(host)
  cleanups.push(async () => {
    hub.stop()
    await host.close()
    store.close()
  })
  return { store, host, hub, imageDir, notes, transfers }
}

/** The PC on its link: answers each command it is sent with `answer`. */
function pcAnswers(host: TestHost, answer: (tool: string, args: Record<string, unknown>) => { ok: boolean; value: unknown }): void {
  let seen = 0
  const timer = setInterval(() => {
    const commands = host.events.filter((e) => e.name === 'device.command' && e.deviceId === 'dev_pc')
    for (const event of commands.slice(seen)) {
      const payload = event.payload as { id: string; tool: string; args: Record<string, unknown> }
      const out = answer(payload.tool, payload.args)
      void host.rpc.get('device.result')?.('dev_pc', [payload.id, out.ok, out.value])
    }
    seen = commands.length
  }, 10)
  cleanups.push(() => clearInterval(timer))
}


describe('the brain reaching his PC and phone', () => {
  it('writes its own row from what it lends, so the brain that hears its hello writes the same list', async () => {
    const lent: DeviceTool[] = [{ name: 'files_move', description: 'y'.repeat(900), params: { type: 'object', properties: {} }, group: 'files', readOnly: false }]
    const { hub, store } = await hubWith({ lent })
    await hub.refresh()
    const self = await store.get('device', 'dev_server')
    expect(self?.tools).toEqual([{ ...lent[0], description: 'y'.repeat(600) }])
  })

  it('says at once that the PC is offline, since when, and that nothing ran', async () => {
    const away = minutesAgo(10)
    const { hub, store } = await hubWith({ pcSeen: away.at })
    const started = Date.now()
    const out = await hub.call('DESKTOP-MSHPVRG', 'files_list', { path: 'C:\\Users\\past9' }, 'main', testContext())
    expect(Date.now() - started).toBeLessThan(1000)
    expect(out.state).toBe('waiting')
    expect(out.text).toContain(`DESKTOP-MSHPVRG is offline since ${away.hhmm}`)
    expect(out.text).toContain('files_list has not run')
    expect((await store.list('device_command'))[0]?.status).toBe('queued')
    expect((await hub.list()).find((d) => d.id === 'dev_pc')?.state).toContain(`offline since ${away.hhmm}`)
  })

  it('counts the PC away as soon as its link closes, without waiting for its lastSeen to age', async () => {
    const { hub, host, store } = await hubWith()
    host.connected.add('dev_pc')
    host.facts.set('dev_pc', { ...facts('DESKTOP-MSHPVRG', { platform: 'windows' }), tools: PC_TOOLS })
    await hub.refresh()
    expect((await hub.list()).find((d) => d.id === 'dev_pc')?.state).toBe('online')
    host.connected.delete('dev_pc')
    await hub.refresh()
    expect((await hub.list()).find((d) => d.id === 'dev_pc')?.state).toMatch(/^offline since \d\d:\d\d$/)
    const out = await hub.call('DESKTOP-MSHPVRG', 'files_list', {}, 'main', testContext())
    expect(out.text).toContain('is offline since')
    expect((await store.get('device', 'dev_pc'))?.revoked).toBe(false)
  })

  it('holds a command for a link that has not said hello yet, and sends it once the hello is in', async () => {
    const { hub, host, store } = await hubWith()
    host.connected.add('dev_pc')
    const pending = hub.call('DESKTOP-MSHPVRG', 'files_list', {}, 'main', testContext())
    await waitFor(async () => (await store.list('device_command')).length === 1, 2000)
    expect(host.events.filter((e) => e.name === 'device.command')).toEqual([])
    host.facts.set('dev_pc', { ...facts('DESKTOP-MSHPVRG', { platform: 'windows' }), tools: PC_TOOLS })
    pcAnswers(host, () => ({ ok: true, value: { text: 'Desktop, Documents' } }))
    await hub.deliverQueued()
    expect(await pending).toMatchObject({ ok: true, state: 'done', text: 'Desktop, Documents' })
  })

  it('names the switch when the PC does not lend a tool', async () => {
    const { hub } = await hubWith()
    const out = await hub.call('DESKTOP-MSHPVRG', 'shell_run', { command: 'start notepad' }, 'main', testContext())
    expect(out.text).toContain('has no shell_run')
    expect(out.text).toContain('does not lend its shell tools now')
    expect(out.text).toContain('device_share')
  })

  it('a file pulled from the PC lands on the brain as a file with a path, never as base64 in the chat or the row', async () => {
    const { hub, host, store, imageDir } = await hubWith()
    host.connected.add('dev_pc')
    host.facts.set('dev_pc', { ...facts('DESKTOP-MSHPVRG', { platform: 'windows' }), tools: PC_TOOLS })
    const bytes = Buffer.alloc(2 * 1024 * 1024, 7)
    pcAnswers(host, (tool) => (tool === 'file_send' ? { ok: true, value: { type: 'file', name: 'CV 2026.pdf', mime: 'application/pdf', size: bytes.length, data: bytes.toString('base64') } } : { ok: false, value: 'no' }))
    const out = await hub.call('DESKTOP-MSHPVRG', 'file_send', { path: 'C:\\Users\\past9\\Documents\\CV 2026.pdf' }, 'main', testContext())
    expect(out.state).toBe('done')
    const saved = join(imageDir, 'CV 2026.pdf')
    expect(out.text).toBe(`File CV 2026.pdf (2.0 MB) saved on this computer: ${saved}`)
    expect(readFileSync(saved).equals(bytes)).toBe(true)
    const row = (await store.list('device_command'))[0]
    expect(row?.result ?? '').not.toContain(bytes.toString('base64').slice(0, 100))
    expect(row?.result.length ?? 0).toBeLessThan(2000)
  })

  it('reads a plain answer as its words, and a phone\'s text and picture parts as text and a picture', async () => {
    const { hub, host } = await hubWith()
    host.connected.add('dev_pc')
    host.facts.set('dev_pc', { ...facts('DESKTOP-MSHPVRG', { platform: 'windows' }), tools: PC_TOOLS })
    pcAnswers(host, () => ({ ok: true, value: [{ type: 'text', text: 'Downloads: 3 files' }, { type: 'image', mime: 'image/png', data: Buffer.from('png').toString('base64') }] }))
    const out = await hub.call('DESKTOP-MSHPVRG', 'files_list', {}, 'main', testContext())
    const [words, picture] = out.text.split('\n')
    expect(words).toBe('Downloads: 3 files')
    expect(picture).toMatch(/^\[\[image:.+\.png]]$/)
  })

  it('a phone the brain does not hold is reached through the brain this node links to, and counted away without one', async () => {
    const linked = await hubWith({ relayUp: true })
    expect((await linked.hub.list()).find((d) => d.id === 'dev_phone')?.state).toBe('online')
    const alone = await hubWith({ relayUp: false })
    expect((await alone.hub.list()).find((d) => d.id === 'dev_phone')?.state).toMatch(/^offline since/)
  })

  it('send_file to the PC goes through the same transfer queue as every other device', async () => {
    const { hub, host, store, transfers } = await hubWith()
    host.connected.add('dev_pc')
    host.facts.set('dev_pc', { ...facts('DESKTOP-MSHPVRG', { platform: 'windows' }), tools: PC_TOOLS })
    const got: Array<Record<string, unknown>> = []
    pcAnswers(host, (tool, args) => {
      got.push({ tool, ...args })
      return { ok: true, value: { status: 'received', bytes: 5, path: 'C:\\received\\report.pdf' } }
    })
    const file = join(tempDir(), 'report.pdf')
    writeFileSync(file, 'hello')
    const out = await hub.sendFile(file, 'DESKTOP-MSHPVRG', '', 'main')
    // ONE path: the same queue a phone uses (no second one-shot protocol for computers), and the agent gets its id.
    expect(out).toMatchObject({ ok: true, state: 'waiting' })
    expect(out.text).toContain('Transfer transfer-1')
    expect(transfers.calls).toEqual(['dev_pc'])
    expect(got).toEqual([])
    // Never a replicated command row carrying the bytes.
    expect(await store.list('device_command')).toEqual([])
  })

  it('send_file to an offline PC says so at once and keeps the file where it is', async () => {
    const away = minutesAgo(5)
    const { hub } = await hubWith({ pcSeen: away.at })
    const file = join(tempDir(), 'report.pdf')
    writeFileSync(file, 'hello')
    const out = await hub.sendFile(file, 'DESKTOP-MSHPVRG', '', 'main')
    // Queued, but never a bare "queued": it says the device is away, that the file is kept here, and when it gives up.
    expect(out.ok).toBe(true)
    expect(out.text).toContain(`DESKTOP-MSHPVRG is offline since ${away.hhmm}${dayNote(away.at)}`)
    expect(out.text).toContain('gives up with a reason after 30 minutes')
    expect(out.text).toContain('transfer transfer-1')
  })

  it('send_file to the phone still goes through the transfer queue, from the agent tool too', async () => {
    const { hub, store, transfers } = await hubWith()
    const tools = deviceTools({
      store,
      selfId: () => 'dev_server',
      commands: () => null,
      transfers: () => transfers.sender,
      resolveTarget: (ref, chat) => hub.resolveFileTarget(ref, chat),
      sendFile: (path, target, name, chat) => hub.sendFile(path, target, name, chat),
      openLocal: () => undefined,
    })
    const file = join(tempDir(), 'photo.jpg')
    writeFileSync(file, 'jpg')
    const said = await toolNamed(tools, 'send_file').run({ path: file, device: 'A35' }, testContext())
    // The phone is not connected in this fixture, so the answer says exactly that and still queues the file.
    expect(said).toContain('A35 is offline since')
    expect(said).toContain('transfer transfer-1')
    expect(transfers.calls).toEqual(['dev_phone'])
  })

  it('tells every agent which devices are there and that it acts on them', async () => {
    const away = minutesAgo(40)
    const { hub } = await hubWith({ relayUp: false, phoneSeen: away.at })
    const line = await hub.reachLine()
    expect(line).toContain('DESKTOP-MSHPVRG (his computer, online)')
    expect(line).toContain(`A35 (his phone, offline since ${away.hhmm}`)
    expect(line).not.toContain('impetix')
    expect(line).toContain('device_tool')
    expect(line).toContain('send_file')
    for (const role of ['main', 'helper', 'project'] as const) {
      const prompt = buildSystemPrompt({ settings: DEFAULT_SETTINGS, now: new Date(), platform: 'linux', memories: [], goals: [], tasks: [], latestUserText: 'hi', role, ...(role === 'helper' ? { helper: { label: 'h', brief: 'b', mark: '' } } : {}), devicesLine: line } as Parameters<typeof buildSystemPrompt>[0])
      expect(prompt).toContain('HIS DEVICES')
      expect(prompt).toContain('- His linked devices: ')
    }
  })
})

// ---- two real nodes: the PC links out to the server ----

function secretsMap(): { get(n: string): string | null; set(n: string, v: string): void; delete(n: string): void } {
  const data = new Map<string, string>()
  return { get: (n) => data.get(n) ?? null, set: (n, v) => void data.set(n, v), delete: (n) => void data.delete(n) }
}

async function node(name: string, tools: Tool[] = []): Promise<{ service: DevicesService; store: Store; dir: string }> {
  const dir = tempDir()
  const store = new Store(join(dir, 'agent.db'))
  const service: DevicesService = new DevicesService({
    userData: dir,
    store,
    secrets: secretsMap(),
    registry: new HandlerRegistry(),
    appVersion: '1.0.0',
    nodeName: () => name,
    platform: 'linux',
    ready: () => true,
    busy: () => false,
    rendererDir: join(dir, 'renderer'),
    emitWindow: () => undefined,
    deviceTools: new DeviceToolHost({ tools: () => tools, context: (signal) => noCtx(signal), shared: () => service.shareGroups(), inbox: join(dir, 'received'), ranDir: tempDir() }),
  })
  cleanups.push(async () => {
    await service.stop()
    store.close()
  })
  await service.start()
  return { service, store, dir }
}

async function listenOn(service: DevicesService): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await service.configure({ listen: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 30000) })
    const status = await service.setEnabled(true)
    if (status.running) return `https://127.0.0.1:${status.port}`
  }
  throw new Error('no port')
}

describe('end to end: the server reaches the PC over the PC\'s own link', () => {
  it('lists, pulls and pushes files on the PC, and hears at once when the PC is gone', async () => {
    const server = await node('impetix')
    const serverBase = await listenOn(server.service)
    const serverSelf = await server.store.get('device', server.service.identity.nodeId)
    const pcDocs = tempDir()
    writeFileSync(join(pcDocs, 'notes.txt'), 'from the PC')
    const pc = await node('DESKTOP-MSHPVRG', [fakeTool('files_list', async () => readdirSync(pcDocs).join('\n'))])
    if (serverSelf !== null) await pc.store.upsert('device', { ...serverSelf, urls: [serverBase] })
    await listenOn(pc.service)
    const pcSelf = await pc.store.get('device', pc.service.identity.nodeId)
    if (pcSelf !== null) await server.store.upsert('device', pcSelf)
    server.service.passTable().replaceAll({ ...server.service.passTable().all(), ...pc.service.passTable().all() })
    await pc.service.uplinkNow()
    const pcId = pc.service.identity.nodeId
    // Linked = its link is open and it said hello (a command sent before the hello would be dropped).
    await waitFor(() => server.service.host().factsOf(pcId) !== null, 15_000)

    const imageDir = join(server.dir, 'attachments', 'from-devices')
    // The real transfer engine over this very link: a push to the PC is chunked and checked, not a fake queue.
    const transfersDir = join(server.dir, 'file-transfers')
    const engine = new TransferEngine({
      directory: transfersDir,
      selfId: () => server.service.identity.nodeId,
      link: () => makeTransferLink({
        host: server.service.host(),
        callConnected: (target, tool, args) => hub.callEphemeral(target, tool, args as JsonObject),
        callSelf: async () => { throw new Error('not used here') },
        peers: async () => [],
        pass: () => 'test-pass',
        selfId: () => server.service.identity.nodeId,
      }),
    })
    const hub = new DeviceToolHub({
      store: server.store,
      selfId: () => server.service.identity.nodeId,
      noteBack: () => undefined,
      transfers: () => engine,
      imageDir,
      tickMs: 200,
      waitMs: 15_000,
      lentCatalogue: () => server.service.lentTools(),
    })
    hub.attach(server.service.host())
    cleanups.push(() => hub.stop())
    await hub.refresh()

    const listed = await hub.call('DESKTOP-MSHPVRG', 'files_list', { path: pcDocs }, 'main', testContext())
    expect(listed).toMatchObject({ ok: true, state: 'done', text: 'notes.txt' })

    const pulled = await hub.call('DESKTOP-MSHPVRG', 'file_send', { path: join(pcDocs, 'notes.txt') }, 'main', testContext())
    expect(pulled.text).toBe(`File notes.txt (11 B) saved on this computer: ${join(imageDir, 'notes.txt')}`)
    expect(readFileSync(join(imageDir, 'notes.txt'), 'utf8')).toBe('from the PC')

    const report = join(tempDir(), 'report.txt')
    writeFileSync(report, 'for the PC')
    const pushed = await hub.sendFile(report, 'DESKTOP-MSHPVRG', '', 'main')
    expect(pushed).toMatchObject({ ok: true, state: 'waiting' })
    const transferId = /transfer ([0-9a-f-]{36})/i.exec(pushed.text)?.[1] ?? ''
    for (let i = 0; i < 60 && transferId !== ''; i++) {
      await engine.tick()
      if ((await engine.get(transferId)).status === 'delivered') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    // It landed on the PC, byte for byte, and the record says where.
    const finished = await engine.get(transferId)
    expect(finished.reason, finished.status).toBe('')
    expect(readFileSync(join(pc.dir, 'received', 'report.txt'), 'utf8')).toBe('for the PC')
    expect((await engine.get(transferId)).savedTo).toContain('report.txt')

    // The PC goes away: the next call says so at once instead of waiting.
    await pc.service.setEnabled(false)
    await waitFor(() => !server.service.host().isConnected(pcId), 15_000)
    await hub.refresh()
    const started = Date.now()
    const gone = await hub.call('DESKTOP-MSHPVRG', 'files_list', {}, 'main', testContext())
    expect(Date.now() - started).toBeLessThan(1500)
    expect(gone.text).toMatch(/^DESKTOP-MSHPVRG is offline since \d\d:\d\d, so files_list has not run/)
    expect(existsSync(join(pc.dir, 'received'))).toBe(true)
  }, 90_000)
})
