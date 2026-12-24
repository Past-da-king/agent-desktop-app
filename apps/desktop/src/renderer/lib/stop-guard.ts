/**
 * Stopping a run cannot be undone (its process and browser tabs end), so a stop control takes two taps: the first
 * arms it, the second within the window stops. Pure: the caller passes the time.
 */

/** How long an armed stop waits for its second tap before it goes back by itself. */
export const STOP_ARM_MS = 4000
/** A press that travels further than this is a swipe, not a tap. */
export const SWIPE_LIMIT_PX = 8

/** The one armed stop control of a list, or none. */
export type StopArm = { id: string; until: number } | null

export interface Point {
  x: number
  y: number
}

export function isStopArmed(arm: StopArm, id: string, now: number): boolean {
  return arm !== null && arm.id === id && now < arm.until
}

export function tapStop(arm: StopArm, id: string, now: number): { stop: boolean; arm: StopArm } {
  if (isStopArmed(arm, id, now)) return { stop: true, arm: null }
  return { stop: false, arm: { id, until: now + STOP_ARM_MS } }
}

export function movedTooFar(from: Point, to: Point): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > SWIPE_LIMIT_PX
}
