/**
 * When a routine fires next, and how to say it so nobody has to convert it in their head (1 Dec 2026).
 *
 * The scheduler on a server runs in UTC while the person reads South African time, and a routine's "05:30" means
 * 05:30 where the routine runs. So the list and the Routines page say "2 Dec 05:30 UTC", and when the person's own
 * zone differs they get it too: "2 Dec 07:30 SAST (05:30 UTC)". Pure functions, no Electron and no store, so the
 * main process, the renderer and the headless node all say the same thing.
 */
import type { TriggerRow } from '@agent/core'

/** A wall clock in one zone: its date (yyyy-mm-dd) and the minutes after midnight. */
export interface Wall {
  day: string
  minutes: number
}

export const DAY_MS = 86_400_000

const formatters = new Map<string, Intl.DateTimeFormat>()

/** The clock in `timeZone` (the computer's own zone when it is absent). A zone is never cached for "": TZ can change. */
function formatterFor(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? ''
  const cached = key === '' ? undefined : formatters.get(key)
  if (cached !== undefined) return cached
  const made = new Intl.DateTimeFormat('en-CA', {
    ...(key === '' ? {} : { timeZone: key }),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  if (key !== '') formatters.set(key, made)
  return made
}

/** The wall clock in `timeZone` at `stamp`. */
export function wallAt(stamp: number, timeZone?: string): Wall {
  const parts: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(stamp))) parts[part.type] = part.value
  return {
    day: `${parts['year']}-${parts['month']}-${parts['day']}`,
    minutes: Number(parts['hour']) * 60 + Number(parts['minute']),
  }
}

/** The calendar day in `timeZone` at `stamp`, as yyyy-mm-dd. */
export function dayKeyOf(stamp: number, timeZone?: string): string {
  return wallAt(stamp, timeZone).day
}

/** Minutes east of UTC in `timeZone` at `stamp` (120 for South Africa). */
export function zoneOffsetMinutes(stamp: number, timeZone?: string): number {
  const minute = stamp - (((stamp % 60_000) + 60_000) % 60_000)
  const wall = wallAt(minute, timeZone)
  const [year, month, day] = wall.day.split('-').map(Number) as [number, number, number]
  return (Date.UTC(year, month - 1, day, 0, wall.minutes) - minute) / 60_000
}

/** Minutes after midnight for "HH:mm", or null when it is not a real time. */
export function minutesOfDay(spec: string): number | null {
  if (!/^\d{1,2}:\d{2}$/.test(spec)) return null
  const [hours, minutes] = spec.split(':').map((part) => Number(part))
  if (hours === undefined || minutes === undefined) return null
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

/**
 * The moment the wall clock reads `minutes` after midnight on the day `now` falls on: built from the wall-clock time
 * itself, never by adding elapsed minutes to midnight, so it is right on the days the clock changes. A time the day
 * skips (the spring gap) is the first valid minute after it; a time the day has twice (the fall) is the first one.
 */
export function dailySlotAt(now: number, minutes: number, timeZone?: string): number {
  const today = wallAt(now, timeZone)
  const [year, month, day] = today.day.split('-').map(Number) as [number, number, number]
  const asUtc = Date.UTC(year, month - 1, day, 0, minutes)
  const candidates = new Set<number>()
  for (const probe of [asUtc - DAY_MS, asUtc, asUtc + DAY_MS]) {
    const moment = asUtc - zoneOffsetMinutes(probe, timeZone) * 60_000
    const wall = wallAt(moment, timeZone)
    if (wall.day === today.day && wall.minutes === minutes) candidates.add(moment)
  }
  if (candidates.size > 0) return Math.min(...candidates)
  // The clock skips this time: the first valid minute at or after it.
  let moment = asUtc - zoneOffsetMinutes(asUtc - DAY_MS, timeZone) * 60_000
  for (let step = 0; step < 24 * 60; step += 1) {
    const before = wallAt(moment - 60_000, timeZone)
    if (before.day !== today.day || before.minutes < minutes) break
    moment -= 60_000
  }
  return moment
}

/**
 * The short name people use for a zone, with its standing and daylight spellings ("SAST", "GMT"/"BST"). The runtime's
 * own short names are offsets on this build ("GMT+2" for Johannesburg), which is exactly what made people convert in
 * their head, so the common zones are named here and anything else keeps its offset.
 */
const ZONE_NAMES: Record<string, { std: number; name: string; dst?: number; dstName?: string }> = {
  UTC: { std: 0, name: 'UTC' },
  'Etc/UTC': { std: 0, name: 'UTC' },
  GMT: { std: 0, name: 'UTC' },
  'Africa/Johannesburg': { std: 120, name: 'SAST' },
  'Africa/Lagos': { std: 60, name: 'WAT' },
  'Africa/Nairobi': { std: 180, name: 'EAT' },
  'Africa/Cairo': { std: 120, name: 'EET', dst: 180, dstName: 'EEST' },
  'Europe/London': { std: 0, name: 'GMT', dst: 60, dstName: 'BST' },
  'Europe/Dublin': { std: 0, name: 'GMT', dst: 60, dstName: 'IST' },
  'Europe/Lisbon': { std: 0, name: 'WET', dst: 60, dstName: 'WEST' },
  'Europe/Paris': { std: 60, name: 'CET', dst: 120, dstName: 'CEST' },
  'Europe/Berlin': { std: 60, name: 'CET', dst: 120, dstName: 'CEST' },
  'Europe/Madrid': { std: 60, name: 'CET', dst: 120, dstName: 'CEST' },
  'Europe/Amsterdam': { std: 60, name: 'CET', dst: 120, dstName: 'CEST' },
  'America/New_York': { std: -300, name: 'EST', dst: -240, dstName: 'EDT' },
  'America/Chicago': { std: -360, name: 'CST', dst: -300, dstName: 'CDT' },
  'America/Denver': { std: -420, name: 'MST', dst: -360, dstName: 'MDT' },
  'America/Los_Angeles': { std: -480, name: 'PST', dst: -420, dstName: 'PDT' },
  'Asia/Dubai': { std: 240, name: 'GST' },
  'Asia/Kolkata': { std: 330, name: 'IST' },
  'Asia/Singapore': { std: 480, name: 'SGT' },
  'Asia/Tokyo': { std: 540, name: 'JST' },
  'Australia/Sydney': { std: 600, name: 'AEST', dst: 660, dstName: 'AEDT' },
  'Pacific/Auckland': { std: 720, name: 'NZST', dst: 780, dstName: 'NZDT' },
}

/** The zone's short name at `stamp`, or its offset when it has no name here. */
export function zoneLabel(timeZone: string, stamp: number): string {
  const offset = zoneOffsetMinutes(stamp, timeZone)
  const known = ZONE_NAMES[timeZone]
  if (known !== undefined) {
    if (offset === known.std) return known.name
    if (known.dst !== undefined && offset === known.dst && known.dstName !== undefined) return known.dstName
  }
  const sign = offset < 0 ? '-' : '+'
  const hours = Math.floor(Math.abs(offset) / 60)
  const minutes = Math.abs(offset) % 60
  return `UTC${sign}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

/** The computer's own IANA zone, with UTC when the runtime cannot name one. */
export function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** "2 Dec 05:30 UTC": a moment said in one zone, with the zone named. */
export function formatFire(stamp: number, timeZone: string = localZone()): string {
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }).format(new Date(stamp))
  const wall = wallAt(stamp, timeZone)
  const clock = `${String(Math.floor(wall.minutes / 60)).padStart(2, '0')}:${String(wall.minutes % 60).padStart(2, '0')}`
  return `${day} ${clock} ${zoneLabel(timeZone, stamp)}`
}

/** The same moment in a second zone: the day too when it is another day there ("2 Dec 23:30 GMT (3 Dec 00:30 CET)"). */
export function formatFireSameDay(stamp: number, first: string, second: string): string {
  const sameDay = dayKeyOf(stamp, first) === dayKeyOf(stamp, second)
  if (!sameDay) return formatFire(stamp, second)
  const wall = wallAt(stamp, second)
  const clock = `${String(Math.floor(wall.minutes / 60)).padStart(2, '0')}:${String(wall.minutes % 60).padStart(2, '0')}`
  return `${clock} ${zoneLabel(second, stamp)}`
}

export interface NextFire {
  /** The moment of the slot: the one that is about to run when `due` is true. */
  at: number
  /** True when the slot has passed and it has not run, so it runs now (catching up). */
  due: boolean
}

/**
 * The next moment a routine fires, in the zone its times are read in (`timeZone`), or null when it never does again
 * (off, an event routine, a one-off that already ran).
 */
export function nextFireAt(
  trigger: Pick<TriggerRow, 'kind' | 'spec' | 'enabled' | 'lastRunAt' | 'createdAt'>,
  now: number,
  timeZone?: string,
): NextFire | null {
  if (!trigger.enabled) return null
  switch (trigger.kind) {
    case 'event':
      return null
    case 'at': {
      const at = Date.parse(trigger.spec)
      if (!Number.isFinite(at)) return null
      if (at > now) return { at, due: false }
      return trigger.lastRunAt !== null && trigger.lastRunAt >= at ? null : { at, due: true }
    }
    case 'interval': {
      const minutes = Number(trigger.spec)
      if (!Number.isInteger(minutes) || minutes <= 0) return null
      const at = (trigger.lastRunAt ?? trigger.createdAt) + minutes * 60_000
      return { at, due: at <= now }
    }
    case 'daily': {
      const minutes = minutesOfDay(trigger.spec)
      if (minutes === null) return null
      const todayAt = dailySlotAt(now, minutes, timeZone)
      const ranToday = trigger.lastRunAt !== null && dayKeyOf(trigger.lastRunAt, timeZone) === dayKeyOf(now, timeZone)
      if (!ranToday) {
        // Ahead today, or already passed and about to catch up: either way today's slot.
        return { at: todayAt, due: todayAt <= now }
      }
      // It ran today: tomorrow's, read from tomorrow's own wall clock (the clocks may change tonight).
      return { at: dailySlotAt(now + DAY_MS, minutes, timeZone), due: false }
    }
    default:
      return null
  }
}

export interface DescribeFireOptions {
  /** The zone the routine's time is read in (the zone of the computer that runs it). Default: this computer's. */
  routineZone?: string
  /** The zone to say it in. Default: this computer's. */
  zone?: string
  /** A second zone to say it in as well, in brackets: the person's own when it is not the computer's. */
  alsoIn?: string
}

/**
 * "2 Dec 05:30 UTC", or "2 Dec 07:30 SAST (05:30 UTC)" when a second zone is named, or "1 Dec 05:30 UTC (due now)"
 * for a slot that is catching up. Says so plainly when a routine does not fire on a clock.
 */
export function describeNextFire(
  trigger: Pick<TriggerRow, 'kind' | 'spec' | 'enabled' | 'lastRunAt' | 'createdAt'>,
  now: number,
  options: DescribeFireOptions = {},
): string {
  if (trigger.kind === 'event') return 'when its worker sends something'
  const routineZone = options.routineZone ?? options.zone ?? localZone()
  const zone = options.zone ?? routineZone
  const fire = nextFireAt(trigger, now, routineZone)
  if (fire === null) return trigger.enabled ? 'not again' : 'off'
  const main = formatFire(fire.at, zone)
  const other = options.alsoIn === undefined || options.alsoIn === zone ? '' : ` (${formatFireSameDay(fire.at, zone, options.alsoIn)})`
  return `${main}${other}${fire.due ? ' (due now)' : ''}`
}
