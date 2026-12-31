/**
 * What a linked device may write through replication (/v1/sync/push, and what this node pulls from it), by the role
 * the person gave it. The same rule rpc-policy.ts keeps for calls, for synced rows.
 *
 *  - The sender is the device whose pass (or pinned certificate) carried the page. Nothing a row says about where it
 *    came from counts.
 *  - Its role is the one on this node's own copy of its device row, read again for every row, so a role change, a
 *    device taken out or a device let back in holds from the very next row.
 *  - `brain`: full replication. A brain runs the agent, so its rows are the agent's and the person's.
 *  - Any other linked device (`hands`, `screen`, both): DEFAULT DENY. Two things only, and never the row as sent, only
 *    the fields named here laid over the row this node already has:
 *      1. the progress and result of a tool call a brain addressed to it;
 *      2. its own presence: name, addresses, facts, the tools it offers, last seen. Never its roles, its place in the
 *         order, its certificate or whether it is still in.
 *    What the person does on a phone does not come this way: it is an RPC call, checked in rpc-policy.ts.
 *  - A device this node does not know, or that was taken out: nothing.
 *
 * Every brain applies this to what it is handed directly, and brains replicate only with brains, so a refused row has
 * no other way in.
 */
import type { Change, DeviceRole } from '@agent/core'

import { cleanFacts, cleanTools } from './facts'
import type { DeviceFacts } from './types'

export const ROW_NOT_ALLOWED = 'this device may not write that'
export const SENDER_UNKNOWN = 'this device is not linked here'

/** device-tools.ts keeps a result under 1.5 MB. */
const MAX_RESULT_CHARS = 1_500_000
const MAX_NOTE_CHARS = 500

export type Standing = 'full' | 'limited' | 'none'

/** What a device's row lets it write. */
export function standingOf(row: { deleted: boolean; payload: Record<string, unknown> }): Standing {
  if (row.deleted || row.payload['revoked'] === true) return 'none'
  const roles = row.payload['roles']
  if (!Array.isArray(roles) || roles.length === 0) return 'none'
  return (roles as DeviceRole[]).includes('brain') ? 'full' : 'limited'
}

export type LimitedWrite =
  | { kind: 'refuse'; reason: string }
  /** Allowed, and nothing in it is new. */
  | { kind: 'same' }
  /** Allowed: the row to keep, made from ours. `ordered`: only when the change is newer than our copy. */
  | { kind: 'write'; payload: Record<string, unknown>; ordered: boolean }

const REFUSE: LimitedWrite = { kind: 'refuse', reason: ROW_NOT_ALLOWED }

/** One change from a linked device that is not a brain. `existing` is this node's live copy of the row, or null. */
export function limitedWrite(change: Change, sender: string, existing: Record<string, unknown> | null, now: number): LimitedWrite {
  if (existing === null || change.deleted || change.restore === true) return REFUSE
  if (change.entity === 'device_command') return commandAnswer(change.payload, sender, existing, now)
  if (change.entity === 'device' && change.id === sender) return presence(change.payload, existing, now)
  return REFUSE
}

const PROGRESS: Readonly<Record<string, number>> = { queued: 0, sent: 1, done: 2, failed: 2, expired: 2 }

function commandAnswer(sent: Record<string, unknown>, sender: string, existing: Record<string, unknown>, now: number): LimitedWrite {
  if (existing['kind'] !== 'tool' || existing['target'] !== sender) return REFUSE
  const status = sent['status']
  if (status !== 'sent' && status !== 'done' && status !== 'failed') return REFUSE
  // Only forward, and an ended call stays as it ended: a repeat changes nothing.
  if ((PROGRESS[status] ?? 0) <= (PROGRESS[String(existing['status'])] ?? 2)) return { kind: 'same' }
  const payload: Record<string, unknown> = { ...existing, status, updatedAt: now }
  if (status === 'sent') {
    payload['note'] = typeof sent['note'] === 'string' ? sent['note'].slice(0, MAX_NOTE_CHARS) : ''
  } else {
    const result = sent['result']
    if (typeof result !== 'string' || result.length > MAX_RESULT_CHARS) return REFUSE
    payload['result'] = result
    payload['note'] = ''
  }
  return { kind: 'write', payload, ordered: false }
}

function presence(sent: Record<string, unknown>, existing: Record<string, unknown>, now: number): LimitedWrite {
  const before = isRecord(existing['facts']) ? existing['facts'] : {}
  const payload: Record<string, unknown> = { ...existing }
  // What kind of device it is and its certificate were settled when it was paired. Every string goes through the same
  // checks as a hello (facts.ts); what it leaves out stays as we have it.
  const clean = (over: Record<string, unknown>): DeviceFacts | null =>
    cleanFacts({ ...over, kind: existing['kind'], platform: existing['platform'], fingerprint: before['fingerprint'], tools: undefined, wakeOnly: undefined })
  const facts = isRecord(sent['facts']) && typeof sent['facts']['name'] === 'string' ? clean(sent['facts']) : null
  if (facts !== null) payload['facts'] = facts
  if (typeof sent['name'] === 'string' && sent['name'].trim() !== '') payload['name'] = clean({ name: sent['name'] })?.name ?? existing['name']
  if (Array.isArray(sent['urls'])) payload['urls'] = clean({ urls: sent['urls'] })?.urls ?? existing['urls']
  if (sent['tools'] !== undefined) payload['tools'] = cleanTools(sent['tools'])
  const seen = sent['lastSeen']
  const held = typeof existing['lastSeen'] === 'number' ? existing['lastSeen'] : 0
  if (typeof seen === 'number' && Number.isFinite(seen) && Math.min(seen, now) > held) payload['lastSeen'] = Math.min(seen, now)
  return JSON.stringify(payload) === JSON.stringify(existing) ? { kind: 'same' } : { kind: 'write', payload, ordered: true }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
