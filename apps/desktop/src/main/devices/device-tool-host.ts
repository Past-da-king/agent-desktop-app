/**
 * This node's own tools for the agents on other devices (protocol s11): the app's existing tool implementations
 * (the agent browser, notify, ask_user and request_approval shown in this app, files), plus file_send and
 * file_receive for moving a file in one step. A command { kind: "tool", id, tool, args, chatId, deadlineMs } runs
 * here and its answer goes back with device.result. Each group can be switched off; shell is off by default.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join } from 'node:path'

import type { JsonObject, Tool, ToolContext } from '@agent/core'

import { TransferInbox, TransferSource, type TransferChunk, type TransferReply } from './file-transfer'
import { RanCommands, type AlreadyRan } from './ran-commands'
import { contentTypeFor } from './server'
import type { DeviceTool, DeviceToolCommand, DeviceToolGroup, DeviceToolResult } from './types'

export type ShareGroup = 'browser' | 'files' | 'notifications' | 'approval' | 'shell'
export const SHARE_GROUPS: readonly ShareGroup[] = ['browser', 'files', 'notifications', 'approval', 'shell']
/** Protocol s11 defaults: on for browser, files, notifications and approval; off for shell. */
export const DEFAULT_SHARE: Readonly<Record<ShareGroup, boolean>> = { browser: true, files: true, notifications: true, approval: true, shell: false }

const DEFAULT_DEADLINE_MS = 120_000
const BROWSER_DEADLINE_MS = 600_000
// A person answering (device-tools.ts HUMAN_DEADLINE_MS): ten minutes, not a machine's two.
const HUMAN_TOOLS = new Set(['request_approval', 'ask_user', 'browser_handoff'])
/** Files up to this size travel inside the answer (base64); a bigger one is refused rather than half sent. */
export const MAX_INLINE_FILE = 16 * 1024 * 1024
const IMAGE_MARKER = /\[\[image:([^\]]+)]]/g
/** The description length a receiving node keeps (device-tools.ts cleanTools), so both sides write the same row. */
const MAX_DESCRIPTION = 600
/**
 * How long a command id is remembered. One command can reach this node twice: over its link to the brain (the
 * device.command event) and as the replicated device_command row (DeviceToolRunner). It must run once. This memory
 * shares the first run's answer; `ran-commands.ts` keeps the ids on disk for a repeat after a restart.
 */
const RAN_TTL_MS = 30 * 60_000

const FIXED_GROUPS: Record<string, ShareGroup> = {
  notify_user: 'notifications',
  ask_user: 'approval',
  request_approval: 'approval',
  files_list: 'files',
  files_read: 'files',
  files_find: 'files',
  files_write: 'files',
  // Tidying his folders from another device (the server holds the chat, the files are on his PC).
  files_move: 'files',
  file_send: 'files',
  file_receive: 'files',
  receive_file: 'files',
  transfer_serve: 'files',
  shell_run: 'shell',
  run_code: 'shell',
  // Working in his programs (agent-cursor/) acts on this computer as he would: it goes with the shell switch, so it
  // is off until he lends this computer's shell.
  screen_windows: 'shell',
  screen_read: 'shell',
  screen_act: 'shell',
}

const READ_ONLY = new Set(['browser_look', 'browser_read', 'browser_wait_for', 'files_list', 'files_read', 'files_find', 'file_send', 'transfer_serve'])

/** Safe to repeat, so not written down: reading changes nothing, and receive_file keeps a repeated chunk once. */
const REPEATABLE = new Set([...READ_ONLY, 'receive_file'])

/** The group a tool of this app belongs to, or null when it is not one this node shares. */
export function groupOf(name: string): ShareGroup | null {
  if (name.startsWith('browser_') || name === 'webapp_run' || name === 'webapp_test') return 'browser'
  return FIXED_GROUPS[name] ?? null
}

export interface DeviceToolHostDeps {
  /** The app's tools (the main toolset); only the shareable ones are offered. */
  tools: () => Tool[]
  /** A context for one command: ask/approve show their cards in this app, the browser gets its own tab. */
  context: (signal: AbortSignal, command: DeviceToolCommand) => ToolContext | Promise<ToolContext>
  /** The person's switches, per group. */
  shared: () => Record<ShareGroup, boolean>
  /** Where file_receive puts what it is given. */
  inbox: string
  /** The folder that keeps which commands already ran here, across restarts. */
  ranDir: string
  log?: (message: string, detail?: Record<string, unknown>) => void
}

/** A file's own name in a folder, with " (2)" and on when it is taken: two transfers never overwrite each other. */
export function uniqueTarget(directory: string, name: string): string {
  const safe = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  const clean = safe === '' || safe === '.' || safe === '..' ? 'file' : safe.slice(0, 120)
  let target = join(directory, clean)
  for (let n = 2; statSync(target, { throwIfNoEntry: false }) !== undefined; n += 1) {
    const ext = extname(clean)
    target = join(directory, `${clean.slice(0, clean.length - ext.length)} (${n})${ext}`)
  }
  return target
}

/**
 * A chunk of a file from another device (the ONE transfer's put): kept as numbered parts, joined and checked against
 * its sha256 when the last one arrives, then put in the received files. A repeated chunk is stored once, so a lost
 * acknowledgement never starts a second copy, and the answer says where the sender carries on from.
 */
export async function runReceiveFile(inbox: string, args: Record<string, unknown>): Promise<TransferReply> {
  const chunk = args as unknown as TransferChunk
  mkdirSync(inbox, { recursive: true })
  const store = new TransferInbox(join(inbox, '.chunks'))
  return store.accept(chunk, async (name) => {
    mkdirSync(inbox, { recursive: true })
    return uniqueTarget(inbox, name)
  })
}

/**
 * One source for every pull served here: it keeps each file's size and sha256 per path+mtime, so a 200 MB file is
 * hashed once for the whole pull instead of once per chunk (that was 800 reads of the file: minutes instead of
 * seconds).
 */
const servedSource = new TransferSource()

/** A chunk of a file FROM this computer, for another device pulling it (the ONE transfer's get). */
export async function runServeFile(args: Record<string, unknown>): Promise<unknown> {
  const path = typeof args['path'] === 'string' ? args['path'].trim() : ''
  const index = typeof args['index'] === 'number' ? args['index'] : Number(args['index'] ?? 0)
  if (path === '' || !isAbsolute(path)) throw new Error('A pull needs the full path of a file on this computer.')
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('A pull needs a chunk index.')
  return servedSource.read(path, index)
}

/**
 * A whole file from another device, in one piece (the path for a device older than 0.2.184): written into the received
 * files under a name that is never taken. A call with no bytes is refused instead of writing an empty file - that is
 * how eleven 0-byte "file" entries appeared in the received folder and one of them was called a delivery
 * (11 Dec 2026).
 */
export async function runFileReceive(inbox: string, args: Record<string, unknown>): Promise<string> {
  const name = typeof args['name'] === 'string' ? args['name'] : ''
  const encoded = args['data']
  if (typeof encoded !== 'string') throw new Error('file_receive needs the file\'s bytes, base64, in data. Nothing was written.')
  const data = Buffer.from(encoded, 'base64')
  const declared = typeof args['size'] === 'number' ? args['size'] : undefined
  if (data.length === 0 && declared !== 0) throw new Error('file_receive got no bytes, so nothing was written (an empty file is not a delivery).')
  if (declared !== undefined && declared !== data.length) throw new Error(`file_receive got ${data.length} bytes for a file announced as ${declared}. Nothing was written.`)
  if (data.length > MAX_INLINE_FILE) throw new Error('That file is bigger than 16 MB.')
  mkdirSync(inbox, { recursive: true })
  const target = uniqueTarget(inbox, name)
  writeFileSync(target, data)
  return JSON.stringify({ type: 'file', path: target, size: data.length, sha256: createHash('sha256').update(data).digest('hex') })
}

function fileTools(inbox: string): Tool[] {
  return [
    {
      spec: {
        name: 'file_send',
        description: 'Send a file from this computer to the agent that asks: its bytes come back in the answer (up to 16 MB).',
        schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path of the file on this computer' } }, required: ['path'] },
      },
      run: async (input) => {
        const path = typeof input['path'] === 'string' ? input['path'] : ''
        const info = path === '' ? undefined : statSync(path, { throwIfNoEntry: false })
        if (info === undefined || !info.isFile()) throw new Error('That file is not on this computer.')
        if (info.size > MAX_INLINE_FILE) throw new Error('That file is bigger than 16 MB.')
        return JSON.stringify({ type: 'file', name: basename(path), mime: contentTypeFor(path), size: info.size, data: readFileSync(path).toString('base64') })
      },
    },
    {
      spec: {
        name: 'file_receive',
        description: 'Put a file on this computer, in the app\'s received files folder. Returns where it was saved.',
        schema: {
          type: 'object',
          properties: { name: { type: 'string', description: 'File name' }, data: { type: 'string', description: 'The bytes, base64' } },
          required: ['name', 'data'],
        },
      },
      run: async (input) => runFileReceive(inbox, input as Record<string, unknown>),
    },
    {
      spec: {
        name: 'receive_file',
        description: 'Take a file from another of the person\'s devices in 256 KB chunks (transferId, index, dataBase64; index 0 also name, size, sha256 and total). Answers nextIndex, then the path once the whole file is here and checked. Resumable: send the same index again and it is kept once.',
        schema: { type: 'object', properties: { transferId: { type: 'string' }, index: { type: 'number' }, dataBase64: { type: 'string' }, name: { type: 'string' }, size: { type: 'number' }, sha256: { type: 'string' }, total: { type: 'number' } }, required: ['transferId', 'index', 'dataBase64'] },
      },
      run: async (input) => JSON.stringify(await runReceiveFile(inbox, input as Record<string, unknown>)),
    },
    {
      spec: {
        name: 'transfer_serve',
        description: 'Give another of the person\'s devices one chunk of a file on this computer, by path and chunk index (the pull half of the ONE transfer).',
        schema: { type: 'object', properties: { path: { type: 'string' }, index: { type: 'number' }, transferId: { type: 'string' } }, required: ['path', 'index'] },
      },
      run: async (input) => JSON.stringify(await runServeFile(input as Record<string, unknown>)),
    },
  ]
}

/** A tool's text answer as the device.result value: its text, its images inline, a file as itself. */
export function resultValue(text: string, readImage: (path: string) => Buffer | null = safeRead): unknown {
  if (text.startsWith('{"type":"file"')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      // Plain text after all.
    }
  }
  const images: Array<{ type: 'image'; mime: string; data: string }> = []
  for (const match of text.matchAll(new RegExp(IMAGE_MARKER.source, 'g'))) {
    const path = match[1] ?? ''
    const bytes = readImage(path)
    if (bytes !== null) images.push({ type: 'image', mime: contentTypeFor(path), data: bytes.toString('base64') })
  }
  const clean = text.replace(new RegExp(IMAGE_MARKER.source, 'g'), '').trim()
  return images.length === 0 ? { text: clean } : { text: clean, images }
}

function safeRead(path: string): Buffer | null {
  try {
    const info = statSync(path)
    return info.isFile() && info.size <= MAX_INLINE_FILE ? readFileSync(path) : null
  } catch {
    return null
  }
}

export class DeviceToolHost {
  private readonly own: Tool[]
  /** Commands started here, by id, so a second delivery of one gets the first run's answer instead of a second run. */
  private readonly ran = new Map<string, { at: number; result: Promise<DeviceToolResult> }>()
  /** The same, on disk: a repeat after a restart is answered, never run (ran-commands.ts). */
  readonly kept: RanCommands

  constructor(private readonly deps: DeviceToolHostDeps) {
    this.own = fileTools(deps.inbox)
    this.kept = new RanCommands(deps.ranDir)
  }

  private available(): Map<string, { tool: Tool; group: ShareGroup }> {
    const shared = this.deps.shared()
    const out = new Map<string, { tool: Tool; group: ShareGroup }>()
    for (const tool of [...this.deps.tools(), ...this.own]) {
      const group = groupOf(tool.spec.name)
      if (group === null || !shared[group] || out.has(tool.spec.name)) continue
      out.set(tool.spec.name, { tool, group })
    }
    return out
  }

  /** What this node offers now, for its hello and its device row. */
  catalogue(): DeviceTool[] {
    return [...this.available().values()].map(({ tool, group }) => ({
      name: tool.spec.name,
      description: tool.spec.description.slice(0, MAX_DESCRIPTION),
      params: tool.spec.schema as Record<string, unknown>,
      group: group as DeviceToolGroup,
      readOnly: READ_ONLY.has(tool.spec.name),
    }))
  }

  /**
   * Runs one command. Never throws: every failure is an answer the brain can read. The same command id twice (the
   * link and the replicated row both brought it, or the brain sent it again after a reconnect) runs once: the second
   * caller gets the first run's answer.
   */
  run(raw: unknown): Promise<DeviceToolResult> {
    const command = toolCommand(raw)
    if (command === null) return Promise.resolve({ ok: false, error: 'That is not a tool command.' })
    const now = Date.now()
    for (const [id, entry] of this.ran) if (now - entry.at > RAN_TTL_MS) this.ran.delete(id)
    const before = this.ran.get(command.id)
    if (before !== undefined) return before.result
    const result = this.runOnce(command)
    this.ran.set(command.id, { at: now, result })
    return result
  }

  private async runOnce(command: DeviceToolCommand): Promise<DeviceToolResult> {
    const found = this.available().get(command.tool)
    if (found === undefined) return { ok: false, error: `${command.tool} is not shared on this device.` }
    const limit = HUMAN_TOOLS.has(command.tool) || found.group === 'browser' ? BROWSER_DEADLINE_MS : DEFAULT_DEADLINE_MS
    const deadline = Math.min(Math.max(command.deadlineMs > 0 ? command.deadlineMs : DEFAULT_DEADLINE_MS, 1000), limit)
    const controller = new AbortController()
    const expired = (): Error => new Error(`${command.tool} took longer than ${Math.round(deadline / 1000)} s.`)
    // Context resolution may cross devices. Cover it with the same deadline as execution,
    // and refuse late lookup results before they can start a side effect.
    const timeout = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(expired()), { once: true })
    })
    const timer = setTimeout(() => controller.abort(), deadline)
    let claimed = false
    const ended = (result: DeviceToolResult): DeviceToolResult => {
      if (claimed) this.kept.finish(command.id, command.tool, result.ok)
      return result
    }
    try {
      const run = (async () => {
        const context = await this.deps.context(controller.signal, command)
        if (controller.signal.aborted) throw expired()
        if (!REPEATABLE.has(command.tool)) {
          // On disk before it runs. When that cannot be saved it does not run: a repeat could not be told apart.
          let before: AlreadyRan | null
          try {
            before = this.kept.claim(command.id, command.tool)
          } catch (error) {
            throw new Error(`${command.tool} was not run: this device could not save that it was starting (${error instanceof Error ? error.message : 'disk error'}).`)
          }
          if (before !== null) return before
          claimed = true
        }
        return found.tool.run(command.args as JsonObject, context)
      })()
      const text = await Promise.race([run, timeout])
      if (typeof text !== 'string') return text.ok ? { ok: true, value: { text: text.text } } : { ok: false, error: text.text }
      return ended({ ok: true, value: resultValue(text) })
    } catch (error) {
      this.deps.log?.('Device tool failed', { tool: command.tool })
      return ended({ ok: false, error: error instanceof Error ? error.message.slice(0, 2000) : 'The tool failed.' })
    } finally {
      clearTimeout(timer)
    }
  }
}

export function toolCommand(raw: unknown): DeviceToolCommand | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (value['kind'] !== 'tool' || typeof value['id'] !== 'string' || value['id'] === '' || typeof value['tool'] !== 'string') return null
  const args = typeof value['args'] === 'object' && value['args'] !== null && !Array.isArray(value['args']) ? (value['args'] as Record<string, unknown>) : {}
  return {
    kind: 'tool',
    id: value['id'],
    tool: value['tool'],
    args,
    chatId: typeof value['chatId'] === 'string' ? value['chatId'] : '',
    deadlineMs: typeof value['deadlineMs'] === 'number' && Number.isFinite(value['deadlineMs']) ? value['deadlineMs'] : 0,
  }
}
