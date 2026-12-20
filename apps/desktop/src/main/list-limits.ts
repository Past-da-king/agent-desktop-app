import { DEVICE_MAX_BYTES, DEVICE_MAX_ROWS } from '../shared/device-list'

export class ReadTooLarge extends Error {
  constructor() { super('Read too large. Request a smaller page with limit and offset, or use data.get for one row.') }
}

export function pageBounds(value: unknown, fallback = DEVICE_MAX_ROWS): { limit: number; offset: number } {
  const opts = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
  const limit = opts['limit'] === undefined ? fallback : opts['limit']
  const offset = opts['offset'] === undefined ? 0 : opts['offset']
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive integer')
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
  return { limit: Math.min(DEVICE_MAX_ROWS, limit), offset }
}

/** Count UTF-8 bytes a row at a time, before the transport serializes the whole answer. */
export function checkPage<T>(rows: T[]): T[] {
  let bytes = 2
  if (rows.length > DEVICE_MAX_ROWS) throw new ReadTooLarge()
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > DEVICE_MAX_BYTES) throw new ReadTooLarge()
  }
  return rows
}
