/**
 * "Give to a helper" (31 Dec 2026): a message he wrote starts a normal helper, and that helper answers him in the same
 * chat itself, with the main agent never told. These are the rows every window and phone reads:
 *
 *   his helper's card   kind 'helper', meta.given = the id of his message
 *   its answer          kind 'notice', meta.helperAnswer = { id, name, model, state }, the text is its own words
 *   his reply to it     kind 'notice', meta.toHelper = { id, name }, the text is his own words
 *
 * Both chat rows are notices on purpose: everything that reads the conversation for the main agent takes 'user' and
 * 'agent' rows as what he said to it and what it said, and neither of these is.
 */
export type HelperAnswerState = 'done' | 'failed' | 'stopped' | 'working'

export interface HelperAnswer {
  /** The helper's card. */
  id: string
  name: string
  /** What it thinks with, as Settings names it. */
  model: string
  /** 'working': a line it wrote while it carries on. */
  state: HelperAnswerState
}

export interface ToHelper {
  id: string
  name: string
}

export const GIVE_ID = /^give-[A-Za-z0-9_-]{8,56}$/
export const REPLY_ID = /^reply-[A-Za-z0-9_-]{8,56}$/

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function helperAnswerOf(meta: Record<string, unknown>): HelperAnswer | null {
  const raw = objectOf(meta['helperAnswer'])
  if (raw === null || str(raw['id']) === '') return null
  const state = raw['state']
  return { id: str(raw['id']), name: str(raw['name']) || 'Helper', model: str(raw['model']), state: state === 'failed' || state === 'stopped' || state === 'working' ? state : 'done' }
}

export function toHelperOf(meta: Record<string, unknown>): ToHelper | null {
  const raw = objectOf(meta['toHelper'])
  if (raw === null || str(raw['id']) === '') return null
  return { id: str(raw['id']), name: str(raw['name']) || 'Helper' }
}

/** Did he start this helper himself, from a message of his? */
export function isGiven(meta: Record<string, unknown>): boolean {
  return str(meta['given']) !== ''
}
