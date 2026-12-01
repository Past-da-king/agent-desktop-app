/**
 * The routine scheduler (PLAN.md M7): every 30 seconds it looks for routines that are due and runs
 * them through the Runner as background ROUTINE runs. It also runs on start and when the computer
 * wakes from sleep, so a slot missed while the app was closed is caught up once, not once per slot.
 *
 * Routines run side by side, up to Settings > Routines at once (3 by default): a long one never holds the rest
 * (1 Dec 2026: one serial queue let the Cosmiprint trend watch, 06:30 to 07:06 UTC, starve the Strat CMS daily
 * routine past its late window, and it was skipped without a word). The same routine never runs twice at once,
 * and the distributed claims still decide which brain runs a slot.
 */
import type { TriggerRow } from '@agent/core'

import { DAY_MS, dailySlotAt, dayKeyOf, formatFire, minutesOfDay, zoneLabel } from '../../shared/next-fire'
import type { DataStore } from './data'
import { updateLive } from './data'
import { isLimitFailure, limitRetryLeft, limitWaitMs, waitWords } from './limit-backoff'
import type { RoutineRunResult } from './runner'

// Said here as well: the list, the Routines page and the scheduler must never disagree about when a routine fires.
export { dailySlotAt, describeNextFire, formatFire, minutesOfDay, nextFireAt, zoneLabel } from '../../shared/next-fire'

/**
 * One slot of a routine as the brain that runs it holds it: `key` is the same on every brain for the same slot
 * (routine id + the slot's time), so a tool or message that supports an idempotency key can dedupe on it; `fence` is the
 * monotonic token the claim authority gave this claim; `verify` asks the authority again that this brain still holds
 * it (checked before the run starts).
 */
export interface RoutineSlot {
  key: string
  fence: number
  verify?: () => Promise<boolean>
}

export interface RoutineRunner {
  runRoutine(trigger: TriggerRow, slot?: { key: string; fence: number }): Promise<RoutineRunResult>
}

/** Called once a routine finishes with a result worth a notification. */
export type RoutineResultNotice = (triggerId: string, name: string, result: string) => void

export interface SchedulerDeps {
  store: DataStore
  runner: RoutineRunner
  /** Tests pin the clock; production uses the real one. */
  now?: () => number
  /** How often the scheduler wakes. Production is 30 seconds. */
  intervalMs?: number
  /** The notification side; the scheduler decides when a result is worth showing. */
  notifyRoutine?: RoutineResultNotice
  /**
   * Runs a built-in routine (TriggerRow.builtin) on "Run now". Its timing belongs to its owner (End of day: the
   * memory service, which also catches up a missed day), so the tick never runs it.
   */
  runBuiltin?: (trigger: TriggerRow) => Promise<RoutineRunResult>
  /** "Run now" on an event routine: its desk looks at what is waiting (workers/router.ts). */
  runEvent?: (trigger: TriggerRow) => Promise<RoutineRunResult>
  /**
   * Devices (s12): every brain holds the same routines, so a due one runs on exactly one of them. False: another
   * brain runs this slot (its lastRunAt arrives by replication). Absent: this brain runs every routine (alone).
   */
  claim?: (trigger: TriggerRow, slotKey: string) => Promise<boolean | RoutineSlot>
  /**
   * Decisions (docs/decisions.md): asked before a routine that opted in (deltaCheck) runs. skip: true skips this run (nothing
   * new); anything else, an error included, runs it as always. Absent: every routine runs.
   */
  precheck?: (trigger: TriggerRow) => Promise<{ skip: boolean; reason: string }>
  /** The zone daily times are read in (an IANA name). Absent: the zone of this computer. */
  timeZone?: string
  /**
   * How many routines may run at the same time (Settings > Routines at once); 0 or blank = no limit. Absent: 3.
   * A routine that is due while they are all busy waits for the next pass instead of being dropped.
   */
  maxRoutines?: () => number
}

export const SCHEDULER_INTERVAL_MS = 30_000

/** How many routines run side by side when Settings says nothing: enough that a long one never holds the rest. */
export const DEFAULT_ROUTINES_AT_ONCE = 3
/** A run this late says so, in its history and in its own brief, instead of pretending it ran on time. */
export const LATE_NOTE_MS = 2 * 60_000
export const LAST_RESULT_CHARS = 300
export const WAITING_RESULT = 'Waiting for you'

export class Scheduler {
  private readonly store: DataStore
  private readonly runner: RoutineRunner
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly notifyRoutine: RoutineResultNotice
  private readonly runBuiltin: ((trigger: TriggerRow) => Promise<RoutineRunResult>) | null
  private readonly runEvent: ((trigger: TriggerRow) => Promise<RoutineRunResult>) | null
  private readonly claim: ((trigger: TriggerRow, slotKey: string) => Promise<boolean | RoutineSlot>) | null
  private readonly timeZone: string | undefined
  private readonly precheck: ((trigger: TriggerRow) => Promise<{ skip: boolean; reason: string }>) | null
  /** Slots another brain took (claim said no), by routine id, with the lastRunAt they were due at. */
  private readonly elsewhere = new Map<string, number | null>()
  /**
   * Routines whose last run failed because the AI is at its limit (rate limit, quota, plan limit): each is tried
   * again once the wait is over (5 min, 15 min, an hour) instead of failing again on every slot, and the person is
   * told once when it first fails and once if it gives up.
   */
  private readonly limited = new Map<string, { hits: number; retryAt: number }>()

  private readonly maxRoutines: (() => number) | null
  /** The routines running right now, by routine id: the same one never starts twice, and they run side by side. */
  private readonly running = new Map<string, Promise<void>>()
  /** One selection at a time: two passes must never start the same slot twice. */
  private picking: Promise<void> | null = null
  /** The last pass stopped because every slot was busy: a slot that frees then starts the rest at once. */
  private full = false

  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(deps: SchedulerDeps) {
    this.store = deps.store
    this.runner = deps.runner
    this.now = deps.now ?? Date.now
    this.intervalMs = deps.intervalMs ?? SCHEDULER_INTERVAL_MS
    this.notifyRoutine = deps.notifyRoutine ?? (() => undefined)
    this.runBuiltin = deps.runBuiltin ?? null
    this.runEvent = deps.runEvent ?? null
    this.claim = deps.claim ?? null
    this.timeZone = deps.timeZone
    this.precheck = deps.precheck ?? null
    this.maxRoutines = deps.maxRoutines ?? null
  }

  /** Look for due routines now, then again every interval. Safe to call more than once. */
  start(): void {
    if (this.timer !== null) return
    this.stopped = false
    void this.tick()
    this.timer = setInterval(() => {
      void this.tick()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** The computer just woke up: catch up immediately rather than waiting for the next wake. */
  resume(): Promise<void> {
    return this.tick()
  }

  /**
   * One pass over every routine: everything that is due starts now, side by side up to the limit, and the pass
   * settles when the runs it started have finished. A run still going never holds the next pass (a 40-minute run
   * must not delay a routine that is due in five minutes), and a routine that could not start for want of a slot
   * starts on the next pass: a missed run catches up, it is never skipped.
   */
  tick(): Promise<void> {
    return this.pass()
  }

  /** Run one routine on demand, even if it is paused. If that same routine is already running, this waits for it. */
  async runNow(id: string): Promise<void> {
    const trigger = await this.store.get('trigger', id)
    if (trigger === null) throw new Error('That routine is not there any more.')
    const already = this.running.get(id)
    if (already !== undefined) return already
    await this.beginRun(trigger, true)
  }

  private async pass(): Promise<void> {
    const started = await this.pick()
    await Promise.allSettled(started)
  }

  /** Choose the routines this pass starts. The selection is quick and never waits for a run; runs go on beside it. */
  private async pick(): Promise<Array<Promise<void>>> {
    while (this.picking !== null) await this.picking.catch(() => undefined)
    let release: () => void = () => undefined
    this.picking = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      return await this.select()
    } finally {
      this.picking = null
      release()
    }
  }

  /** How many routines may run at once: the setting, or 3 when it says nothing; 0 or less means no limit. */
  private static limitOf(value: number | undefined): number {
    if (value === undefined) return DEFAULT_ROUTINES_AT_ONCE
    const limit = Math.floor(value)
    return Number.isFinite(limit) && limit > 0 ? limit : 0
  }

  private hasRoom(): boolean {
    const limit = Scheduler.limitOf(this.maxRoutines?.())
    return limit === 0 || this.running.size < limit
  }

  /** Start one run and keep it in the running map until it settles. Its failure never stops the others. */
  private beginRun(trigger: TriggerRow, force: boolean): Promise<void> {
    const id = trigger.id
    const run = this.execute(trigger, force)
      // A run that fails is recorded by execute itself (its card and its lastResult): it never stops the others.
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.running.get(id) === run) this.running.delete(id)
        // A slot just freed and a routine was waiting for one: it starts now, not at the next 30-second wake.
        if (this.full && !this.stopped) void this.pass().catch(() => undefined)
      })
    this.running.set(id, run)
    return run
  }

  private async select(): Promise<Array<Promise<void>>> {
    if (this.stopped) return []
    this.full = false
    const now = this.now()
    const triggers = await this.store.list('trigger')
    // A slot another brain ran has come back with its result: the person hears it here as if it ran here.
    for (const trigger of triggers) {
      if (!this.elsewhere.has(trigger.id)) continue
      if (trigger.lastRunAt === this.elsewhere.get(trigger.id)) continue
      this.elsewhere.delete(trigger.id)
      if (trigger.lastResult !== '' && trigger.lastResult !== WAITING_RESULT) this.notifyRoutine(trigger.id, trigger.name, trigger.lastResult)
    }
    for (const id of [...this.limited.keys()]) {
      const row = triggers.find((trigger) => trigger.id === id)
      // Deleted, or paused by the person while it waited (a one-off is switched off by its own run): no retry.
      if (row === undefined || (!row.enabled && row.kind !== 'at')) this.limited.delete(id)
    }
    const started: Array<Promise<void>> = []
    for (const trigger of triggers) {
      if (this.stopped) break
      // Already running here: a routine is never in two runs at once, and its slot is not taken twice.
      if (this.running.has(trigger.id)) continue
      const waiting = this.limited.get(trigger.id)
      // Its slots are not run while it waits for the AI's limit to reset; the retry is its next run.
      const retry = waiting !== undefined && waiting.retryAt <= now
      if (waiting !== undefined && !retry) continue
      if (!retry) {
        if (isBuiltin(trigger) || !trigger.enabled || !isDue(trigger, now, this.timeZone)) continue
      }
      // Every slot is used: the rest start as soon as one frees, and are never dropped.
      if (!this.hasRoom()) {
        this.full = true
        break
      }
      // The slot is checked again, and claimed, inside the run: by then it may have run (by hand, or on another
      // brain) or been paused or deleted. A run that cannot be recorded never stops the others.
      started.push(this.beginRun(trigger, retry))
    }
    return started
  }

  private async execute(trigger: TriggerRow, force: boolean): Promise<void> {
    // Re-read: it may have been paused or deleted while this run waited its turn.
    const fresh = await this.store.get('trigger', trigger.id)
    if (fresh === null) return
    if (!fresh.enabled && !force) return

    // A tick's job is checked against the row and the clock as they are NOW (a manual run or another brain may have
    // run the slot while this waited in the queue). "Run now" and a limit retry are explicit and skip this.
    let slot: RoutineSlot | null = null
    if (!force) {
      if (isBuiltin(fresh) || !isDue(fresh, this.now(), this.timeZone)) return
      if (this.claim !== null) {
        const claimed = await this.claim(fresh, slotKey(fresh, this.now(), this.timeZone))
        if (claimed === false) {
          this.elsewhere.set(fresh.id, fresh.lastRunAt)
          return
        }
        if (claimed !== true) slot = claimed
      }
      // The authority still says this brain holds the slot: checked before the slot is recorded.
      if (slot?.verify !== undefined && !(await slot.verify())) return
    }

    // How late this slot is, and whether whole days went by without it: the run is told, and its history says it,
    // so a run held up by load, sleep or a time change catches up in the open instead of looking like it ran on time.
    // Read before the slot is taken: taking it writes lastRunAt, which is the very thing that shows a missed day.
    const startedAt = this.now()
    // A tick's run says it was late; "Run now" and a retry after the AI's limit are the person's or the app's own
    // doing and are not late slots, so they say nothing.
    const late = force || isBuiltin(fresh) ? { prompt: '', result: '' } : lateNote(fresh, startedAt, this.timeZone)
    // The slot is taken the moment the run starts (28 Oct 2026: a run cut off by an update, or killed, left the day's
    // slot open, and the next start ran it again unseen). Whatever happens to this run, this slot never runs again.
    if (!isBuiltin(fresh) && fresh.kind !== 'event') {
      await this.store.upsert('trigger', { id: fresh.id, lastRunAt: startedAt, lastStartedAt: startedAt })
    }

    let outcome: RoutineRunResult
    try {
      if (isBuiltin(fresh)) {
        if (this.runBuiltin === null) throw new Error('That routine can only run from its own page.')
        outcome = await this.runBuiltin(fresh)
      } else if (fresh.kind === 'event') {
        if (this.runEvent === null) throw new Error('Event routines run when their worker sends something.')
        outcome = await this.runEvent(fresh)
      } else {
        const verdict = fresh.deltaCheck === true && this.precheck !== null ? await this.precheck(fresh).catch(() => ({ skip: false, reason: 'error' })) : { skip: false, reason: '' }
        // The fencing token is checked once more right before the run starts, and the slot key goes into the run.
        if (!verdict.skip && slot?.verify !== undefined && !(await slot.verify())) {
          outcome = { text: 'Skipped: another brain holds this slot.', waiting: false, skipped: true }
        } else {
          outcome = verdict.skip
            ? { text: 'Skipped: ' + verdict.reason, waiting: false, skipped: true }
            : await this.runner.runRoutine(late.prompt === '' ? fresh : { ...fresh, prompt: `${fresh.prompt}\n\n${late.prompt}` }, slot === null ? undefined : { key: slot.key, fence: slot.fence })
        }
      }
    } catch (error) {
      outcome = {
        text: error instanceof Error ? error.message || 'The routine could not run.' : 'The routine could not run.',
        waiting: false,
        failed: true,
      }
    }

    const finishedAt = this.now()
    // The run itself failed on the AI's limit: it is tried again after a wait, a few times, and said once.
    const hitLimit = outcome.failed === true && outcome.stopped !== true && !isBuiltin(fresh) && fresh.kind !== 'event' && isLimitFailure(outcome.text)
    const hits = hitLimit ? (this.limited.get(fresh.id)?.hits ?? 0) + 1 : 0
    const retrying = hitLimit && limitRetryLeft(hits)
    if (retrying) this.limited.set(fresh.id, { hits, retryAt: finishedAt + limitWaitMs(hits) })
    else this.limited.delete(fresh.id)
    const again = retrying ? ` It is tried again in ${waitWords(limitWaitMs(hits))}.` : ''
    const said = outcome.waiting || outcome.skipped === true ? '' : late.result
    const result = outcome.waiting
      ? WAITING_RESULT
      : (clip(outcome.text.trim(), LAST_RESULT_CHARS - again.length - said.length) || 'No result.') + again
    const recorded = said === '' ? result : `${said}${result}`

    // Only the run is recorded, on the row as it is now: a pause or an edit made during the run stays, and a routine
    // deleted during the run stays deleted (the store refuses to bring it back). A one-off switches itself off only
    // if it is still the same one-off (not moved to another time meanwhile).
    await updateLive(this.store, 'trigger', fresh.id, (current) => ({
      lastRunAt: finishedAt,
      lastResult: recorded,
      ...(fresh.kind === 'at' && current.kind === 'at' && current.spec === fresh.spec ? { enabled: false } : {}),
    }))

    // A retry that hit the limit again says nothing: the person was told at the first one.
    if (!outcome.waiting && outcome.skipped !== true && !(retrying && hits > 1)) this.notifyRoutine(fresh.id, fresh.name, recorded)
  }
}

/**
 * How late this run is: a line for its own brief, so it can catch up properly, and a line for its history, so the
 * person sees why it arrived at 07:07 instead of 06:30. Both are '' when it is on time.
 */
export function lateNote(trigger: TriggerRow, startedAt: number, timeZone?: string): { prompt: string; result: string } {
  if (trigger.kind !== 'daily') {
    if (trigger.kind !== 'at') return { prompt: '', result: '' }
    const at = Date.parse(trigger.spec)
    if (!Number.isFinite(at) || startedAt - at <= LATE_NOTE_MS) return { prompt: '', result: '' }
    const late = minutesBetween(at, startedAt)
    return {
      prompt: `[Late start: this job was due ${formatFire(at, timeZone)} and is starting now, ${late} minutes late. Say what no longer matters instead of skipping the work.]`,
      result: `Ran ${late} min late. `,
    }
  }
  const minutesOf = minutesOfDay(trigger.spec)
  if (minutesOf === null) return { prompt: '', result: '' }
  const slot = dailySlotAt(startedAt, minutesOf, timeZone)
  const late = minutesBetween(slot, startedAt)
  // Whole days between the slot and the last run before it: the days in the gap never ran at all.
  const previous = trigger.lastRunAt === null ? null : dayKeyOf(trigger.lastRunAt, timeZone)
  const today = dayKeyOf(slot, timeZone)
  const missedDays = previous === null ? 0 : Math.max(0, Math.round((Date.parse(today) - Date.parse(previous)) / DAY_MS) - 1)
  if (missedDays > 0) {
    return {
      prompt: `[Late start: this run was due ${formatFire(slot, timeZone)} and is starting now, ${late} minutes late. ${missedDays === 1 ? 'A whole day' : `${missedDays} whole days`} went by without it. Catch up on what still matters, say plainly what is now too late, and do not skip the work.]`,
      result: `Caught up after ${missedDays === 1 ? 'a missed day' : `${missedDays} missed days`} (due ${formatFire(slot, timeZone)}). `,
    }
  }
  if (startedAt - slot <= LATE_NOTE_MS) return { prompt: '', result: '' }
  return {
    prompt: `[Late start: this run was due ${formatFire(slot, timeZone)} and is starting now, ${late} minutes late. Catch up: do what still matters and say plainly what is now too late.]`,
    result: `Ran ${late} min late (due ${formatFire(slot, timeZone)}). `,
  }
}

function minutesBetween(from: number, to: number): number {
  return Math.max(0, Math.round((to - from) / 60_000))
}

/** A routine the app runs itself; its owner decides when. */
function isBuiltin(trigger: TriggerRow): boolean {
  return typeof trigger.builtin === 'string' && trigger.builtin !== ''
}

/**
 * Is this routine due at `now`?
 *
 * at: the moment has passed and it has not run since. daily: today's time has passed and it has not
 * run today (so a closed app catches up once today, never once per missed day). interval: enough
 * minutes since the last run, or since it was created when it has never run.
 */
export function isDue(trigger: TriggerRow, now: number, timeZone?: string): boolean {
  switch (trigger.kind) {
    case 'at': {
      const at = Date.parse(trigger.spec)
      if (!Number.isFinite(at) || at > now) return false
      return trigger.lastRunAt === null || trigger.lastRunAt < at
    }
    case 'daily': {
      const minutes = minutesOfDay(trigger.spec)
      if (minutes === null) return false
      const todayAt = dailySlotAt(now, minutes, timeZone)
      if (now < todayAt) return false
      if (trigger.lastRunAt !== null && dayKeyOf(trigger.lastRunAt, timeZone) === dayKeyOf(now, timeZone)) return false
      // Late is fine (1 Dec 2026): a slot held up by load, by the app being closed or asleep, or by a change to its
      // time catches up as soon as it can, and the run says in its history that it was late. A run started today and
      // cut off counts as run (lastRunAt is set as it starts).
      return true
    }
    case 'interval': {
      const minutes = Number(trigger.spec)
      if (!Number.isInteger(minutes) || minutes <= 0) return false
      const anchor = trigger.lastRunAt ?? trigger.createdAt
      return now - anchor >= minutes * 60_000
    }
    // Event routines run when a worker emits (workers/router.ts), never on the clock.
    case 'event':
      return false
    default:
      // A kind from a newer build: leave it alone rather than guess.
      return false
  }
}

/**
 * The key of the slot a routine is due for, the same on every brain: daily is its day and time, a one-off its moment,
 * an interval the run it follows. With the routine id it is the idempotency key of that run.
 */
export function slotKey(trigger: TriggerRow, now: number, timeZone?: string): string {
  switch (trigger.kind) {
    case 'daily':
      return `${dayKeyOf(now, timeZone)}T${trigger.spec}`
    case 'at':
      return trigger.spec
    default:
      return `i${trigger.lastRunAt ?? trigger.createdAt}`
  }
}

export function startOfLocalDay(stamp: number): number {
  const date = new Date(stamp)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`
}
