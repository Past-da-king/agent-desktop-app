import type { MemoryRow } from '@agent/core'

export const FRESHNESS_WINDOW_DAYS = { access: 3, deploy: 1, balance: 1, status: 3, other: 7 } as const
export type VolatileKind = keyof typeof FRESHNESS_WINDOW_DAYS
const DAY = 86_400_000

export function isSuperseded(page: Pick<MemoryRow, 'supersededBy'>): boolean {
  return typeof page.supersededBy === 'string' && page.supersededBy.trim() !== ''
}

export function inferVolatility(text: string): { volatility: 'stable' | 'volatile'; volatileKind?: VolatileKind } {
  const patterns: Array<[VolatileKind, RegExp]> = [
    ['access', /\b(login|log[ -]?in|access|password|invited)\b/i],
    ['deploy', /\b(deploy(?:ed|ment)?|live|running)\b/i],
    ['balance', /\b(balance|r\s?\d[\d,.]*)\b/i],
    ['status', /\b(status|open|closed|waiting)\b/i],
  ]
  const match = patterns.find(([, pattern]) => pattern.test(text))
  return match ? { volatility: 'volatile', volatileKind: match[0] } : { volatility: 'stable' }
}

export function freshnessOf(page: MemoryRow, now: Date) {
  const volatile = page.volatility === 'volatile'
  const kind: VolatileKind = page.volatileKind && page.volatileKind in FRESHNESS_WINDOW_DAYS ? page.volatileKind : 'other'
  const checked = typeof page.verifiedAt === 'string' ? Date.parse(page.verifiedAt) : NaN
  const fallback = Number.isFinite(page.updatedAt) && page.updatedAt > 0 ? page.updatedAt : page.createdAt
  const time = Number.isFinite(checked) ? checked : fallback
  const verifiedAt = new Date(Number.isFinite(time) ? time : 0).toISOString()
  const age = Math.max(0, now.getTime() - Date.parse(verifiedAt))
  const ageDays = Math.floor(age / DAY)
  const windowDays = volatile ? FRESHNESS_WINDOW_DAYS[kind] : null
  const stale = windowDays !== null && age > windowDays * DAY
  const label = stale ? `STALE: verified ${ageDays} days ago, window ${windowDays} days, recheck before quoting` : `verified ${ageDays} days ago`
  return { volatile, kind, verifiedAt, ageDays, windowDays, stale, label }
}
