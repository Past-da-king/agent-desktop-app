/**
 * What a working card last really did, and whether it has stalled (Ayanda's gripes, 3 Dec 2026): one line with the
 * last real action (commit, test, file, tool) and its time, and a flag after 10 minutes of nothing, or when handed
 * over work never started. Pure: the side panel and the feed linked devices hear use the same rules.
 */
import type { ChatItem } from '@agent/core'

export const STALL_AFTER_MS = 10 * 60_000

export type ActionKind = 'commit' | 'test' | 'file' | 'tool' | 'reply'

export interface LastAction {
  kind: ActionKind
  text: string
  at: number
}

export interface Stall {
  kind: 'stalled' | 'never-started'
  /** Whole minutes of nothing. */
  minutes: number
  label: string
}

function metaOf(row: { meta: string }): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(row.meta)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

function short(text: string, max = 90): string {
  const one = (text.split('\n').find((line) => line.trim() !== '') ?? '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

const COMMIT = /\bgit\b[^;&|\n]*\bcommit\b/
const PUSH = /\bgit\b[^;&|\n]*\bpush\b|\bgh\s+pr\s+(create|merge)\b/
const TEST = /\b(vitest|jest|pytest|playwright|tsc|typecheck|(npm|pnpm|yarn)\s+(run\s+)?(test|typecheck|lint|build)|go\s+test|cargo\s+test|gradlew?\s+\S*test)/i
const FILE_TOOL = /^(files_write|files_move|write|edit|multiedit|notebookedit|apply_patch|file_change)$/i

/** When a step last moved: the row's update (a long command finishing) where the store gives it, else its start. */
function stampOf(step: ChatItem): number {
  const updated = (step as { updatedAt?: unknown }).updatedAt
  return Math.max(step.createdAt, typeof updated === 'number' ? updated : 0)
}

/** One step row as an action. */
export function actionOfStep(step: ChatItem): LastAction {
  const at = stampOf(step)
  if (step.kind !== 'activity') return { kind: 'reply', text: `Wrote: ${short(step.text, 80)}`, at }
  const meta = metaOf(step)
  const run = typeof meta['run'] === 'object' && meta['run'] !== null ? (meta['run'] as Record<string, unknown>) : {}
  const input = str(run['input'])
  const summary = str(meta['summary']) || step.text
  if (input !== '') {
    if (COMMIT.test(input)) {
      const message = /-m\s+(?:"([^"\n]+)|'([^'\n]+))/.exec(input)
      return { kind: 'commit', text: `Commit: ${short(message?.[1] ?? message?.[2] ?? input)}`, at }
    }
    if (PUSH.test(input)) return { kind: 'commit', text: `Push: ${short(input)}`, at }
    if (TEST.test(input)) return { kind: 'test', text: `Test: ${short(input)}`, at }
  }
  if (FILE_TOOL.test(str(meta['tool']))) return { kind: 'file', text: `File: ${short(summary)}`, at }
  return { kind: 'tool', text: short(summary), at }
}

/** The newest thing done. A commit or test in the last few steps is not hidden by a read that followed it. */
export function lastAction(steps: readonly ChatItem[], since = 0): LastAction | null {
  let newest: ChatItem | undefined
  for (const step of steps) if (step.createdAt >= since && (newest === undefined || stampOf(step) >= stampOf(newest))) newest = step
  return newest === undefined ? null : actionOfStep(newest)
}

export function stallOf(input: { working: boolean; startedAt: number; action: LastAction | null; now: number }): Stall | null {
  if (!input.working) return null
  const from = input.action?.at ?? input.startedAt
  const quiet = input.now - from
  if (from <= 0 || quiet < STALL_AFTER_MS) return null
  const minutes = Math.floor(quiet / 60_000)
  return input.action === null
    ? { kind: 'never-started', minutes, label: `Not started after ${minutes} min` }
    : { kind: 'stalled', minutes, label: `Stalled: nothing for ${minutes} min` }
}
