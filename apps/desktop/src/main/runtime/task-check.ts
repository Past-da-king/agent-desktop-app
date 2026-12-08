/**
 * The end-of-turn "is the task done?" check for a project chat's agent (8 Dec 2026, Ayanda: a project agent finishes
 * the task the main agent gave it, and reports to the main agent once, briefly, only what matters).
 *
 * A project agent's turn can end with the work half done and nothing said to the main agent: it stopped to think out
 * loud, or ran out of steps. When such a turn ends (finished normally, no report to the main agent, no card waiting on
 * him, no task marked blocked) and the newest instruction in that chat came from the main agent, the runtime sends the
 * agent ONE automatic follow-up asking whether the task is done. It is bounded: at most TASK_CHECK_MAX of them per task
 * (counted from the chat's own rows, so a restart or another device cannot reset the count), then the turn's last
 * words go to the main agent as they always did. A message he typed into the project chat himself is his task, not
 * the main agent's: no check after it.
 */
import { senderOfRow } from '../../shared/sender'
import type { ProjectEndState } from './project-turn-forward'

/** At most this many automatic checks per task the main agent gave, so a confused agent cannot loop and burn usage. */
export const TASK_CHECK_MAX = 2

/** Who the check comes from, as the project chat shows it ("From the Task check") and the agent reads it. */
export const TASK_CHECK_NAME = 'Task check'

export const TASK_CHECK_TEXT =
  'Is the task the main agent gave you done? If not, continue working on it now. If it is done, report the result to the main agent in a few lines with message_main. If you are blocked, say what you need with message_main.'

/** How many rows back the count looks: a task with more messages than this since it was given is long past checking. */
export const TASK_CHECK_LOOKBACK = 60

/** A row of the project chat, newest first, as the check reads it. */
export interface TaskCheckRow {
  kind: string
  text: string
  meta: string
}

/** Whether a message row is one of the app's own task checks. */
export function isTaskCheck(row: TaskCheckRow): boolean {
  const via = senderOfRow(row)
  return via !== null && via.from === 'system' && via.name === TASK_CHECK_NAME
}

/**
 * Whether the turn that just ended gets the automatic check. `newestFirst`: the chat's message rows (kind 'user'),
 * newest first. `reported`: the agent wrote to the main agent this turn (message_main). Pure.
 */
export function taskCheckDue(newestFirst: readonly TaskCheckRow[], ended: { state: ProjectEndState; reported: boolean }): boolean {
  if (ended.state !== 'finished' || ended.reported) return false
  let checks = 0
  for (const row of newestFirst) {
    if (row.kind !== 'user') continue
    if (isTaskCheck(row)) {
      checks += 1
      continue
    }
    const via = senderOfRow(row)
    // His own words are the newest instruction: he is talking to this chat himself.
    if (via === null) return false
    // The task: the main agent's newest message into this chat.
    if (via.from === 'main') return checks < TASK_CHECK_MAX
    // Anything else (a helper's result, a linked device's late answer) is part of the work on that task: look past it.
  }
  return false
}
