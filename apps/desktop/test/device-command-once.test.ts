/**
 * A command sent to another device runs once, even when that device's app restarts between two deliveries
 * (devices/ran-commands.ts). Two headless nodes: the sender in this process, the receiver a real agent-node process in
 * its own data folder and port, stopped, killed and started again. The command is run_code adding a line to a file.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Tool } from '@agent/core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startHeadlessDevices } from '../src/headless/devices'
import { startHeadlessRuntime } from '../src/headless/runtime'
import { Store } from '../src/main/db'
import { DEFAULT_SHARE, DeviceToolHost } from '../src/main/devices/device-tool-host'
import { toolPayload } from '../src/main/devices/device-tools'
import { DevicesService } from '../src/main/devices/service'
import { devicesState } from '../src/main/devices/sync'
import { HandlerRegistry } from '../src/main/devices/registry'
import { SettingsStore } from '../src/main/settings'
import { testContext } from './support'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
// Its own build folder: headless.test.ts builds to dist-headless itself, at the same time in a full run.
const OUT = 'command-once-test'
const bundle = join(root, 'dist-headless', OUT, 'agent-node.mjs')
const temps: string[] = []
const closers: Array<() => Promise<unknown> | void> = []

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'command-once-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function cli(...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.on('data', (d: Buffer) => (out += d.toString()))
    child.on('close', (code) => resolve({ code: code ?? -1, out }))
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The pid of the test node on this folder, only when that very process was started with this folder. A pid file left by
 * a killed node can name another process by now (this machine runs a live node too), and an empty one reads as pid 0.
 */
function ownPid(dataDir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dataDir, 'agent-node.pid'), 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 1) return null
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(dataDir) ? pid : null
  } catch {
    return null
  }
}

/** Stops the test node on this folder by its own pid, and nothing else. */
async function stopOwn(dataDir: string, signal: 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
  const pid = ownPid(dataDir)
  if (pid === null) return false
  process.kill(pid, signal)
  await until('the test node stops', () => !alive(pid), 40_000)
  return true
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out: ${what}`)
}

/** The sender in this process and a paired receiver process, linked, the receiver offering run_code. */
async function twoNodes() {
  const built = spawnSync(process.execPath, [join(root, 'scripts', 'build-headless.mjs'), '--bundle'], { cwd: root, encoding: 'utf8', env: { ...process.env, AGENT_HEADLESS_OUT: OUT } })
  expect(built.status, built.stderr).toBe(0)
  const [one, two] = [temp(), temp()]
  for (const dir of [one, two]) new SettingsStore(join(dir, 'settings.json')).save({ shell: 'always', notifications: false })
  const port = await freePort()
  const runtime = await startHeadlessRuntime({ dataDir: one, appDir: root, version: '9.9.9', quiet: true, chromium: null, providerFactory: () => null })
  closers.push(() => runtime.stop(0))
  const sender = await startHeadlessDevices(runtime, { listen: '127.0.0.1', port, name: 'sender', version: '9.9.9', extraUrls: [`https://127.0.0.1:${port}`] })

  const start = async (): Promise<void> => {
    const started = await cli('start', '--daemon', '--data-dir', two)
    expect(started.code, started.out).toBe(0)
  }
  expect((await cli('config', '--port', String(await freePort()), '--data-dir', two)).code).toBe(0)
  const paired = await cli('pair', sender.offer().uri, '--data-dir', two)
  expect(paired.code, paired.out).toBe(0)
  const receiver = /as (dev_\S+)/.exec(paired.out)?.[1] ?? ''
  closers.push(() => stopOwn(two, 'SIGKILL'))
  await start()
  const hub = devicesState.sync!.tools
  const linked = (): boolean => sender.host().isConnected(receiver) && sender.host().factsOf(receiver) !== null
  await until('the receiver links and offers run_code', async () => {
    await hub.refresh()
    const row = await runtime.store.get('device', receiver)
    return linked() && JSON.stringify(row?.tools ?? []).includes('run_code')
  })
  return { runtime, sender, hub, receiver, two, start, linked }
}

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : [])

// Linux: the pid check reads /proc.
describe.runIf(process.platform === 'linux')('a command sent to a linked device runs once across a restart of that device', () => {
  it('finished, restarted, delivered again: the file still has one line and the answer says it already ran', async () => {
    const { runtime, sender, hub, receiver, two, start, linked } = await twoNodes()
    const file = join(temp(), 'effects.txt')
    const code = `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(file)}, 'ran\\n')\nconsole.log('added')`
    const first = await hub.call(receiver, 'run_code', { language: 'javascript', code }, 'main', testContext())
    expect(first.text).toContain('added')
    expect(lines(file)).toEqual(['ran'])
    const row = (await runtime.store.list('device_command')).find((each) => each.tool === 'run_code')!

    expect(await stopOwn(two, 'SIGTERM')).toBe(true)
    await until('the link closes', () => !linked())
    await start()
    await until('the receiver links again', linked)
    // The sender never got the answer, so it sends the same command, same id, again.
    await runtime.store.upsert('device_command', { id: row.id, status: 'sent', result: '' })
    sender.host().emit(receiver, 'device.command', toolPayload(row))
    const now = async () => (await runtime.store.get('device_command', row.id))!
    await until('the repeat is answered', async () => ['done', 'failed'].includes((await now()).status))
    const after = await now()
    console.log(`[finished, restarted, same id again] lines in the file: ${lines(file).length}; status: ${after.status}; answer: ${after.result}`)
    expect(lines(file)).toEqual(['ran'])
    expect(after.status).toBe('done')
    expect(after.result).toContain('Already ran: run_code finished on this device earlier and was not run again')
  }, 180_000)

  it('killed half way: the resend after the restart does not run it, and the sender hears the result is unknown', async () => {
    const { runtime, hub, receiver, two, start } = await twoNodes()
    const dir = temp()
    const file = join(dir, 'effects.txt')
    const go = join(dir, 'go')
    closers.push(() => writeFileSync(go, ''))
    // Adds its line, then is still working when the app is killed.
    const code = `import { appendFileSync, existsSync } from 'node:fs'\nappendFileSync(${JSON.stringify(file)}, 'ran\\n')\nfor (let i = 0; i < 600 && !existsSync(${JSON.stringify(go)}); i++) await new Promise((r) => setTimeout(r, 100))`
    const call = hub.call(receiver, 'run_code', { language: 'javascript', code }, 'main', testContext())
    await until('the first run adds its line', () => lines(file).length === 1)
    expect(await stopOwn(two, 'SIGKILL')).toBe(true)
    writeFileSync(go, '')
    const told = await call
    console.log(`[killed half way] the sender is told: ${told.text}`)

    await start()
    const row = async () => (await runtime.store.list('device_command')).find((each) => each.tool === 'run_code')!
    await until('the resent command is answered', async () => ['done', 'failed'].includes((await row()).status))
    const after = await row()
    console.log(`[killed half way, resent by itself] lines in the file: ${lines(file).length}; status: ${after.status}; answer: ${after.result}`)
    expect(lines(file)).toEqual(['ran'])
    expect(after.status).toBe('failed')
    expect(after.result).toContain('Result unknown')
    expect(told.text).toMatch(/^Result unknown/)
  }, 180_000)
})

describe('opening a link or showing a notification', () => {
  it('happens once per command id, also across a restart', async () => {
    const dir = temp()
    const notify = vi.fn()
    // A new service and tool host on the same folder is the app after a restart.
    const app = (): { otherCommand(command: Record<string, unknown>): Promise<{ ok: boolean; note: string }> } => {
      const store = new Store(':memory:')
      closers.push(() => store.close())
      const deviceTools = new DeviceToolHost({ tools: () => [], context: () => testContext(), shared: () => DEFAULT_SHARE, inbox: dir, ranDir: join(dir, 'ran') })
      return new DevicesService({ userData: dir, store, secrets: { get: () => null, set: () => undefined, delete: () => undefined }, registry: new HandlerRegistry(), appVersion: '1.0.0', nodeName: () => 'pc', platform: 'linux', ready: () => true, busy: () => false, rendererDir: dir, emitWindow: () => undefined, notify, deviceTools }) as never
    }
    const command = { id: 'cmd_note', kind: 'notify', title: 'Hello', body: '' }
    const first = app()
    const both = await Promise.all([first.otherCommand(command), first.otherCommand(command)])
    expect(both).toEqual([{ ok: true, note: 'Shown' }, { ok: true, note: 'Shown' }])
    expect(await app().otherCommand(command)).toMatchObject({ ok: true, note: expect.stringMatching(/^Already ran/) })
    expect(notify).toHaveBeenCalledTimes(1)
  })
})

describe('what is kept on disk', () => {
  const setup = (ranDir: string, run: () => Promise<string>, name = 'run_code'): DeviceToolHost => {
    const tool: Tool = { spec: { name, description: '', schema: { type: 'object' } }, run }
    return new DeviceToolHost({ tools: () => [tool], context: () => testContext(), shared: () => ({ browser: true, files: true, notifications: true, approval: true, shell: true }), inbox: temp(), ranDir })
  }
  const command = (id: string, tool = 'run_code') => ({ kind: 'tool', id, tool, args: {}, chatId: 'main', deadlineMs: 5000 })

  it('saves the id before the command runs, and a cut-off file reads as unknown', async () => {
    const dir = join(temp(), 'ran')
    let atStart = 0
    await setup(dir, async () => { atStart = readdirSync(dir).length; return 'ok' }).run(command('c1'))
    expect(atStart).toBe(1)
    writeFileSync(join(dir, readdirSync(dir)[0]!), '')
    const run = vi.fn(async () => 'ok')
    expect(await setup(dir, run).run(command('c1'))).toMatchObject({ ok: false, error: expect.stringMatching(/^Result unknown/) })
    expect(run).not.toHaveBeenCalled()
  })

  it('a failed command is reported as already ran with an error', async () => {
    const dir = temp()
    await setup(dir, async () => { throw new Error('broke') }).run(command('c1'))
    expect(await setup(dir, async () => 'ok').run(command('c1'))).toMatchObject({ ok: false, error: expect.stringMatching(/^Already ran: run_code ended with an error/) })
  })

  it('does not run when the id cannot be saved', async () => {
    const file = join(temp(), 'not-a-folder')
    writeFileSync(file, '')
    const run = vi.fn(async () => 'ok')
    expect(await setup(file, run).run(command('c1'))).toMatchObject({ ok: false, error: expect.stringContaining('was not run') })
    expect(run).not.toHaveBeenCalled()
  })

  it('forgets an id after a day, and keeps none for a tool that only reads', async () => {
    const dir = temp()
    mkdirSync(dir, { recursive: true })
    await setup(dir, async () => 'ok').run(command('old'))
    const kept = join(dir, readdirSync(dir)[0]!)
    const past = new Date(Date.now() - 25 * 3_600_000)
    utimesSync(kept, past, past)
    await setup(dir, async () => 'ok').run(command('new'))
    expect(existsSync(kept)).toBe(false)
    expect(readdirSync(dir)).toHaveLength(1)
    await setup(dir, async () => 'ok', 'files_read').run(command('read', 'files_read'))
    expect(readdirSync(dir)).toHaveLength(1)
  })
})
