import { expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { backfillVolatility } from '../src/main/memory/freshness-backfill'

it('backfills legacy volatility once without changing the fact age or verification', async () => {
  let clock = Date.parse('2026-11-14T00:00:00Z')
  const store = new Store(':memory:', () => clock)
  try {
    const old = await store.upsert('memory', { title: 'Phumzile has no linked SEI login', body: 'No login.' })
    clock = Date.parse('2026-11-30T00:00:00Z')
    expect(await backfillVolatility(store)).toBe(1)
    const saved = await store.get('memory', old.id)
    expect(saved?.volatility).toBe('volatile')
    expect(saved?.volatileKind).toBe('access')
    expect(saved?.updatedAt).toBe(old.updatedAt)
    expect(saved?.verifiedAt).toBeUndefined()
    expect(await backfillVolatility(store)).toBe(0)
  } finally { store.close() }
})
