import { describe, expect, it } from 'vitest'
import { freshnessOf, inferVolatility, FRESHNESS_WINDOW_DAYS } from '../src/main/memory/freshness'
import type { MemoryRow } from '@agent/core'
const page = { id: 'old', title: 'Phumzile Motau has no linked SEI login', body: '', kind: 'fact', topics: '', pinned: false, source: 'agent', createdAt: Date.parse('2026-11-14T00:00:00Z'), updatedAt: Date.parse('2026-11-14T00:00:00Z'), volatility: 'volatile', volatileKind: 'access' } as MemoryRow
describe('memory freshness', () => {
  it.each(Object.entries(FRESHNESS_WINDOW_DAYS))('uses the %s window and marks it stale only past its boundary', (kind, days) => {
    const row = { ...page, volatileKind: kind } as MemoryRow
    expect(freshnessOf(row, new Date(page.updatedAt + days * 86400000)).stale).toBe(false)
    expect(freshnessOf(row, new Date(page.updatedAt + days * 86400000 + 1)).stale).toBe(true)
  })
  it('falls back to updatedAt and flags the stale access case', () => {
    const result = freshnessOf(page, new Date('2026-11-30T00:00:00Z'))
    expect(result.ageDays).toBe(16)
    expect(result.label).toContain('STALE')
    expect(result.verifiedAt).toBe('2026-11-14T00:00:00.000Z')
  })
  it('classifies unstable facts without marking unrelated facts volatile', () => {
    expect(inferVolatility('An active SEI login').volatileKind).toBe('access')
    expect(inferVolatility('Deployed today').volatileKind).toBe('deploy')
    expect(inferVolatility('Balance R200').volatileKind).toBe('balance')
    expect(inferVolatility('Waiting for approval').volatileKind).toBe('status')
    expect(inferVolatility('Born in Durban').volatility).toBe('stable')
  })
  it('infers legacy access pages without counting unrelated later mentions', () => {
    const legacy = { ...page, volatility: undefined, volatileKind: undefined }
    expect(freshnessOf(legacy, new Date('2026-11-30T00:00:00Z')).stale).toBe(true)
  })
  it('ignores unrelated later mentions', () => {
    expect(inferVolatility(['Family history', 'Born in Durban.', ...Array(20).fill('Earlier years.'), 'The live show was open.'].join(String.fromCharCode(10))).volatility).toBe('stable')
  })
})
