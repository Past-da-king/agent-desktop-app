/**
 * The link side of the ONE file transfer (devices/transfer-engine.ts): the chunk frame is carried by the devices'
 * own request/reply, and this file is that carrier. There is no other transport.
 *
 *   on this node            a phone (over its RPC link)   -> device.command tool call (hub.callEphemeral)
 *   another node here       it dialled in                    -> device.command tool call, same frame
 *   a node that dialled away the paired node link            -> POST /v1/file-link/call { target, tool, args }
 *
 * A peer that holds a device the sender cannot reach makes the same call on its own links (one hop), so a file always
 * goes: sender -> (any node that can see the device) -> device. Only two tools ever cross: `receive_file` (a chunk in)
 * and `transfer_serve` (a chunk out).
 */
import { pinnedFetch } from './pinned-fetch'
import type { DevicesHost } from './types'
import type { TransferLink } from './transfer-engine'

/**
 * The only things a device is ever asked to do for a transfer: a chunk in (receive_file), a chunk out
 * (transfer_serve), and - for a device older than 0.2.184, which has no chunk tools - one whole file in a single
 * piece (file_receive, up to 16 MB).
 */
export const TRANSFER_TOOLS = ['receive_file', 'transfer_serve', 'file_receive'] as const
export type TransferTool = (typeof TRANSFER_TOOLS)[number]

export interface TransferPeer {
  id: string
  urls: string[]
  fp: string
}

export interface TransferLinkDeps {
  host: DevicesHost
  /** Runs one of the two transfer tools on a device connected to this node right now (a phone, a PC that dialled in). */
  callConnected: (target: string, tool: TransferTool, args: Record<string, unknown>) => Promise<unknown>
  /** Runs one of them on this node itself (a node is also a device). */
  callSelf: (tool: TransferTool, args: Record<string, unknown>) => Promise<unknown>
  /** Other nodes this one can reach (their addresses and certificate), to hop through when a device is not here. */
  peers: () => Promise<TransferPeer[]>
  pass: () => string | null
  selfId: () => string
  /** A device's name for the reason lines (the replicated row), or null. */
  nameOf?: (target: string) => string | null
  /** The tools that device says it offers now (its hello), or null when this node has not been told. */
  tools?: (target: string) => string[] | null
  /** The app version that device reported, for a reason a person can act on. */
  versionOf?: (target: string) => string | null
  log?: (line: string, detail?: Record<string, unknown>) => void
  timeoutMs?: number
  /** Does another node answer right now (a phone it holds can be reached through it)? */
  nodesReachable?: () => boolean
}

const CALL_TIMEOUT_MS = 120_000

function isTransferTool(tool: unknown): tool is TransferTool {
  return tool === 'receive_file' || tool === 'transfer_serve' || tool === 'file_receive'
}

/** The engine's view of the link. */
export function makeTransferLink(deps: TransferLinkDeps): TransferLink {
  const timeout = deps.timeoutMs ?? CALL_TIMEOUT_MS
  const callOnSelfOrConnected = async (target: string, tool: TransferTool, args: Record<string, unknown>): Promise<unknown> => {
    if (target === deps.selfId()) return deps.callSelf(tool, args)
    return deps.callConnected(target, tool, args)
  }
  return {
    can(target: string): boolean {
      if (target === deps.selfId()) return true
      if (deps.host.isConnected(target)) return true
      // A phone may be held by another node: a working link there carries the call (one hop).
      return deps.nodesReachable?.() ?? false
    },
    async call(target: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
      if (!isTransferTool(tool)) throw new Error('Not a transfer tool: ' + tool)
      if (target === deps.selfId() || deps.host.isConnected(target)) return callOnSelfOrConnected(target, tool, args)
      const pass = deps.pass()
      if (pass === null || pass === '') throw new Error('This node has no pass to reach another device')
      let last = 'no other node answered'
      for (const peer of await deps.peers()) {
        for (const url of peer.urls) {
          try {
            const response = await pinnedFetch(peer.fp, timeout)(url.replace(/\/+$/, '') + '/v1/file-link/call', {
              method: 'POST',
              headers: { authorization: 'Bearer ' + pass, 'content-type': 'application/json' },
              body: JSON.stringify({ target, tool, args }),
              signal: AbortSignal.timeout(timeout),
            })
            if (response.status === 404) {
              last = 'the device is not on that node'
              continue
            }
            const text = await response.text()
            const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>
            if (response.ok) return body['value']
            if (typeof body['error'] === 'string') {
              // A refusal from the device itself (a hash mismatch, a missing metadata) must reach the sender as it is.
              if (response.status === 400 && /hash|metadata|chunk|size|transferId/i.test(body['error'])) throw new Error(body['error'])
              last = body['error']
              continue
            }
            last = 'the node answered ' + response.status
          } catch (error) {
            if (error instanceof Error && /hash|metadata/i.test(error.message)) throw error
            last = error instanceof Error ? error.message : String(error)
          }
        }
      }
      throw new Error(last)
    },
    name(target: string): string {
      return deps.nameOf?.(target) ?? (target === deps.selfId() ? 'this computer' : 'the other device')
    },
    tools(target: string): string[] | null {
      return deps.tools?.(target) ?? null
    },
    versionOf(target: string): string | null {
      return deps.versionOf?.(target) ?? null
    },
    direct(target: string): boolean {
      return target === deps.selfId() || deps.host.isConnected(target)
    },
  }
}

/**
 * The link routes one brain offers another (`POST /v1/file-link/call`, and the direct chunk put for an older peer). A
 * device that only lends its tools answers on its own link instead.
 */
export function registerTransferLink(deps: TransferLinkDeps): void {
  const { host } = deps
  host.addRoute({
    method: 'GET',
    path: '/v1/file-link/presence',
    auth: 'brain',
    async handle(req) {
      const target = req.query.get('target') ?? ''
      return { status: 200, json: { connected: target !== '' && (target === deps.selfId() || host.isConnected(target)) } }
    },
  })
  host.addRoute({
    method: 'POST',
    path: '/v1/file-link/call',
    auth: 'brain',
    async handle(req) {
      if (req.deviceId === null) return { status: 401, json: { error: 'Not paired' } }
      const body = req.body as Record<string, unknown> | null
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return { status: 400, json: { error: 'Invalid call' } }
      const target = typeof body['target'] === 'string' ? body['target'] : ''
      const tool = body['tool']
      const args = typeof body['args'] === 'object' && body['args'] !== null && !Array.isArray(body['args']) ? (body['args'] as Record<string, unknown>) : {}
      if (target === '' || !isTransferTool(tool)) return { status: 400, json: { error: 'Invalid call' } }
      if (target !== deps.selfId() && !host.isConnected(target)) return { status: 404, json: { error: 'That device is not on this node' } }
      try {
        const value = target === deps.selfId() ? await deps.callSelf(tool, args) : await deps.callConnected(target, tool, args)
        return { status: 200, json: { value } }
      } catch (error) {
        return { status: 400, json: { error: error instanceof Error ? error.message : String(error) } }
      }
    },
  })
  // An older node pushes chunks straight at this one (its own relay route): the same frame, kept working.
  host.addRoute({
    method: 'POST',
    path: '/v1/file-relay/chunk',
    auth: 'brain',
    async handle(req) {
      const body = req.body as Record<string, unknown> | null
      const chunk = typeof body === 'object' && body !== null ? body['chunk'] : null
      if (typeof chunk !== 'object' || chunk === null) return { status: 400, json: { error: 'Invalid chunk' } }
      try {
        return { status: 200, json: await deps.callSelf('receive_file', chunk as Record<string, unknown>) }
      } catch (error) {
        return { status: 400, json: { error: error instanceof Error ? error.message : 'Invalid chunk' } }
      }
    },
  })
}
