/**
 * Routine tools, ported from reference/phone/tools/AgentTools.kt.
 *
 * A routine is a prompt the agent runs later by itself. The desktop v1 kinds are `at` (once),
 * `daily` (a time of day) and `interval` (every N minutes); the phone's email and notification
 * triggers are not part of this app.
 *
 * Creating, changing and deleting a routine raise no approval card (rule of 23 Oct 2026). Every run that holds
 * these tools is the person's own agent: the main agent or a chat he is talking to, a helper one of them started,
 * or a routine he already has (a scheduler routine that makes one `at` routine per meeting raised a card per meeting).
 * A routine is the app's own bookkeeping, not his data, and it cannot act around him: whatever it does when it
 * runs (send, pay, delete his things, touch a secret) asks there, in that run, as any other call does. The routine
 * shows on the Routines page, and in the chat as an activity line, as soon as it is made.
 *
 * A routine works in a profile (3 Dec 2026): the one it names, kept on its row and used by every kind of run, so a
 * job that needs the person's accounts (a meeting follow-up that reads Fathom) reaches them instead of running in
 * General, which holds none of them. See docs/routines-profile.md.
 */
import {
  bool,
  describeEventFilter,
  enumOf,
  int,
  parseEventFilter,
  schema,
  str,
  type AgentProfileInfo,
  type Tool,
  type TriggerRow,
} from '@agent/core'

import { describeNextFire, formatFire, localZone } from '../../shared/next-fire'
import { isBuiltinRoutine } from '../memory/routine'
import { updateLive, type DataStore } from '../runtime/data'
import { parseWhen } from './tasks'

const KINDS: Array<TriggerRow['kind']> = ['at', 'daily', 'interval', 'event']
export const DEFAULT_GATHER_SECONDS = 20
const MIN_INTERVAL_MINUTES = 15

/**
 * What a routine needs from the person's profiles: one found by name or id, General (no accounts of theirs), and
 * every one of them, so a name that is not there is refused with the names that are.
 */
export interface RoutineProfiles {
  find: (ref: string | null | undefined) => AgentProfileInfo | null
  general: () => AgentProfileInfo
  all: () => AgentProfileInfo[]
}

export function routineTools(store: DataStore, now: () => Date = () => new Date(), profiles?: RoutineProfiles): Tool[] {
  return [routineCreate(store, now, profiles), routineList(store, now, profiles), routineUpdate(store, now, profiles), routineDelete(store)]
}

function routineCreate(store: DataStore, now: () => Date, profiles: RoutineProfiles | undefined): Tool {
  return {
    spec: {
      name: 'routine_create',
      description:
        "Create a routine: a prompt you will run later by yourself. kind 'at' = once at a time (spec an ISO date-time like 2026-10-06T07:30); 'daily' = every day (spec HH:mm); 'interval' = every N minutes (spec minutes, at least 15); 'event' = whenever a worker emits a matching event (spec a JSON filter like {\"worker\":\"w_ab12\",\"event\":\"message.*\"}; worker_list names the workers). Every kind works in `profile`: the one whose connected accounts, learned apps and browser sign-ins the run has (leave it out for General, or when this run works in a profile it should carry on in). An event routine runs in its own standing helper, its desk, which remembers earlier runs, works in that profile, hands the work out to helpers and reports to the main agent. Suggest routines before creating one.",
      schema: schema(
        ['name', 'kind', 'spec', 'prompt'],
        {
          name: str('Short name, e.g. Morning brief'),
          kind: enumOf('When it runs', ...KINDS),
          spec: str("ISO for 'at', HH:mm for 'daily', minutes for 'interval', a JSON filter for 'event': worker and/or source, event (* as a wildcard), match {field: text}"),
          prompt: str('What you will do each time, written as an instruction to yourself. For an event routine: the standing brief of its desk (what matters, who owns what, what to hand out)'),
          gather_seconds: int('event only: gather matching events for this many seconds into one run (default 20)'),
          profile: str("The profile the run works in, by name (its connected accounts and browser sign-ins). Leave it out for General, or to inherit the profile this run itself works in: a routine made by the Meetings scheduler stays in Meetings."),
          device: str('Optional, not for event routines: which linked device runs it, by name. Leave out for the best one (a linked server when it can run it).'),
          event_id: str("Optional, 'at' only: the calendar event id of the meeting a follow-up job belongs to, so the job is brought forward when the meeting ends early"),
          delta_check: bool("Optional, 'interval' or 'daily' only: when Fast decisions is on in Settings, skip a run when nothing new reached the app (worker events) since the last run, and say nothing. Only for routines that react to worker events. Default false."),
          catch_up: bool("Kept for older routines and no longer needed: a missed daily run always catches up now, as soon as there is a free slot, and says in its history that it was late."),
        },
      ),
    },
    run: async (input, ctx) => {
      const name = text(input['name']).trim()
      const kind = kindOf(input['kind'])
      const prompt = text(input['prompt']).trim()
      if (name === '') return 'A routine needs a name.'
      if (prompt === '') return 'A routine needs a prompt: what you will do each time.'
      if (kind === null) return 'Not created: kind must be at, daily, interval or event.'

      const spec = text(input['spec']).trim()
      const problem = specProblem(kind, spec, now().getTime())
      if (problem !== null) return `Not created: ${problem}`
      const gather = gatherOf(input['gather_seconds'])
      // The profile it names, else the one this run works in (General for a run that has none: unchanged).
      const asked = text(input['profile']).trim()
      const named = profileNamed(profiles, asked === '' ? inheritedProfile(profiles, ctx) : asked)
      if (named.problem !== null) return `Not created: ${named.problem}`
      const inherited = asked === '' && named.name !== ''
      const device = kind === 'event' ? '' : text(input['device']).trim()
      const eventId = kind === 'at' ? text(input['event_id']).trim() : ''

      const row = await store.upsert('trigger', {
        name,
        kind,
        spec,
        prompt,
        enabled: true,
        lastRunAt: null,
        lastResult: '',
        profile: named.name,
        ...(kind === 'event' ? { gatherSeconds: gather, deskId: '' } : {}),
        ...(device === '' ? {} : { device }),
        ...(eventId === '' ? {} : { eventId }),
        ...(kind === 'daily' && input['catch_up'] === true ? { catchUp: true } : {}),
        ...((kind === 'daily' || kind === 'interval') && input['delta_check'] === true ? { deltaCheck: true } : {}),
      })
      await ctx.activity(`New routine: ${name}`, { tool: 'routine_create' })
      const where = named.name === '' ? '' : ` in the ${named.name} profile${inherited ? ' (this run\'s own)' : ''}`
      return `Routine #${row.id} created: runs ${plainSchedule(kind, spec)}${where}.${
        kind === 'event' ? ` Events are gathered for ${gather} seconds, and one standing helper${named.name === '' ? '' : ` in ${named.name}`} handles every run.` : ''
      }`
    },
  }
}

function routineList(store: DataStore, now: () => Date, profiles: RoutineProfiles | undefined): Tool {
  return {
    spec: {
      name: 'routine_list',
      description:
        'List the routines, when each one runs, the profile it works in and when it fires next (with its zone named, so nothing has to be converted by hand). Use it before suggesting changes.',
      schema: schema([], {}),
    },
    run: async () => {
      const rows = await store.list('trigger')
      if (rows.length === 0) return 'No routines.'
      const at = now().getTime()
      // Said in this computer's own zone, and in UTC when that is not UTC (a server runs in UTC, he reads SAST).
      const zone = localZone()
      const alsoIn = zone === 'UTC' || zone === 'Etc/UTC' ? undefined : 'UTC'
      return rows
        .map((row) => {
          const paused = row.enabled ? '' : ' (paused)'
          const builtin = isBuiltinRoutine(row) ? ' (the app runs this memory pass itself; its prompt only describes it, so change its name, time or on/off)' : ''
          const where = profileWhere(profiles, row)
          const next = ` | next ${describeNextFire(row, at, { zone, ...(alsoIn === undefined ? {} : { alsoIn }) })}`
          const last =
            row.lastRunAt === null
              ? ''
              : ` | last ${formatFire(row.lastRunAt, zone)}: ${row.lastResult === '' ? 'no result' : row.lastResult}`
          return `#${row.id} ${row.name} [${row.kind} ${row.spec}]${paused}${builtin}${where}: ${clip(row.prompt, 100)}${next}${last}`
        })
        .join('\n')
    },
  }
}

function routineUpdate(store: DataStore, now: () => Date, profiles: RoutineProfiles | undefined): Tool {
  return {
    spec: {
      name: 'routine_update',
      description:
        "Change when a routine runs, the profile it works in, or switch it on or off, by id. spec uses the routine's own kind (HH:mm for daily). Built-in routines such as End of day can change only their time and on/off.",
      schema: schema(['id'], {
        id: str('Routine id'),
        spec: str("New time or interval, in the routine's kind"),
        enabled: bool('true to switch it on, false to switch it off'),
        profile: str('The profile it works in from now on, by name (General for none of the person\'s accounts): the connected accounts and browser sign-ins its runs get.'),
      }),
    },
    run: async (input, ctx) => {
      const id = text(input['id']).trim()
      const row = await store.get('trigger', id)
      if (row === null) return `No routine #${id}.`
      const spec = text(input['spec']).trim()
      const enabled = typeof input['enabled'] === 'boolean' ? input['enabled'] : null
      const asked = input['profile'] === undefined || input['profile'] === null ? null : text(input['profile']).trim()
      if (spec === '' && enabled === null && asked === null) return 'Nothing to change: pass spec, enabled, profile or any of them.'
      if (spec !== '') {
        const problem = specProblem(row.kind, spec, now().getTime())
        if (problem !== null) return `Not changed: ${problem}`
      }
      const named = asked === null ? null : profileNamed(profiles, asked)
      if (named !== null && named.problem !== null) return `Not changed: ${named.problem}`
      const said = [
        spec === '' ? '' : `runs ${plainSchedule(row.kind, spec)}`,
        asked === null || named === null ? '' : named.name === '' ? 'runs in General' : `runs in the ${named.name} profile`,
        enabled === null ? '' : enabled ? 'switched on' : 'switched off',
      ]
        .filter((part) => part !== '')
        .join(' and ')
      const changed = await updateLive(store, 'trigger', row.id, () => ({
        ...(spec === '' ? {} : { spec }),
        ...(enabled === null ? {} : { enabled }),
        ...(named === null ? {} : { profile: named.name }),
      }))
      if (changed === null) return `No routine #${id}.`
      await ctx.activity(`Changed routine: ${row.name}`, { tool: 'routine_update' })
      return `Routine #${row.id} now ${said}.`
    },
  }
}

function routineDelete(store: DataStore): Tool {
  return {
    spec: {
      name: 'routine_delete',
      description: 'Delete a routine by id. It stops running immediately.',
      schema: schema(['id'], { id: str('Routine id') }),
    },
    run: async (input, ctx) => {
      const id = text(input['id']).trim()
      const row = await store.get('trigger', id)
      if (row === null) return `No routine #${id}.`
      await store.remove('trigger', row.id)
      await ctx.activity(`Removed routine: ${row.name}`, { tool: 'routine_delete' })
      return 'Deleted.'
    },
  }
}

/**
 * The profile a routine works in, said the way routine_list says it: by its name, or plainly when the profile it
 * names is not on this computer any more (its runs fall back to General, and the person should hear that).
 */
function profileWhere(profiles: RoutineProfiles | undefined, row: TriggerRow): string {
  const wanted = (row.profile ?? '').trim()
  if (wanted === '') return ''
  const hit = profiles?.find(wanted) ?? null
  if (hit === null) return profiles === undefined ? ` | in ${wanted}` : ` | its profile ${wanted} is gone: runs in General`
  if (hit.general) return ' | in General'
  return ` | in ${hit.name}`
}

/** A profile the person names, as it is really called: '' for General, or a line saying there is no such profile. */
function profileNamed(profiles: RoutineProfiles | undefined, ref: string): { name: string; problem: string | null } {
  const wanted = ref.trim()
  if (wanted === '') return { name: '', problem: null }
  // A build with no profiles to look at (a test, or an app before profiles exist) keeps the words it was given.
  if (profiles === undefined) return { name: wanted, problem: null }
  const hit = profiles.find(wanted)
  if (hit === null) {
    const names = profiles.all().map((profile) => profile.name).join(', ')
    return { name: '', problem: `No profile called "${wanted}". The person's profiles: ${names === '' ? 'none yet' : names}.` }
  }
  return { name: hit.general ? '' : hit.name, problem: null }
}

/**
 * The profile the run making this routine works in. General is never inherited: it holds none of the person's
 * accounts, so a routine made from a General run is General until someone names a profile.
 */
function inheritedProfile(profiles: RoutineProfiles | undefined, ctx: { profile?: string }): string {
  const from = (ctx.profile ?? '').trim()
  if (from === '') return ''
  if (profiles === undefined) return from
  const hit = profiles.find(from)
  return hit === null || hit.general ? '' : hit.name
}
/** Null when the spec fits its kind; otherwise a line the model can pass on. */
export function specProblem(kind: TriggerRow['kind'], spec: string, now: number): string | null {
  if (kind === 'at') {
    const at = parseWhen(spec)
    if (at === null) return 'spec must be an ISO date-time, like 2026-10-06T07:30'
    if (at <= now) return 'that time is in the past'
    return null
  }
  if (kind === 'daily') return clockProblem(spec)
  if (kind === 'event') {
    const filter = parseEventFilter(spec)
    return typeof filter === 'string' ? filter : null
  }
  const minutes = Number(spec)
  if (!Number.isInteger(minutes) || minutes < MIN_INTERVAL_MINUTES) {
    return `spec must be whole minutes, at least ${MIN_INTERVAL_MINUTES}`
  }
  return null
}

function clockProblem(spec: string): string | null {
  if (!/^\d{1,2}:\d{2}$/.test(spec)) return 'spec must be HH:mm'
  const [hours, minutes] = spec.split(':').map((part) => Number(part))
  if (hours === undefined || minutes === undefined) return 'spec must be HH:mm'
  if (hours > 23 || minutes > 59) return 'spec must be a real time of day'
  return null
}

function plainSchedule(kind: TriggerRow['kind'], spec: string): string {
  if (kind === 'at') return `once at ${spec.replace('T', ' ')}`
  if (kind === 'daily') return `every day at ${spec}`
  if (kind === 'event') return describeEventFilter(spec).replace(/^When/, 'when')
  return `every ${spec} minutes`
}

function gatherOf(value: unknown): number {
  const seconds = typeof value === 'number' ? value : Number(value)
  if (value === undefined || value === null || value === '' || !Number.isFinite(seconds) || seconds < 0) return DEFAULT_GATHER_SECONDS
  return Math.min(600, Math.round(seconds))
}

function kindOf(value: unknown): TriggerRow['kind'] | null {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value)
    ? (value as TriggerRow['kind'])
    : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}...`
}

/** Kept next to the tool so a caller building a form can offer the same limit. */
export const ROUTINE_MIN_INTERVAL_MINUTES = MIN_INTERVAL_MINUTES
