import type { DataStore } from '../runtime/data'
import { inferVolatility } from './freshness'
import { asWriter } from './history'

/** Metadata is not a verification and must not advance the page's age. */
export async function backfillVolatility(store: DataStore): Promise<number> {
  let count = 0
  for (const page of await store.list('memory')) {
    if (page.volatility !== undefined) continue
    const inferred = inferVolatility([page.title, page.body].join('\n'))
    await asWriter('app', 'reconciler: classify existing memory', () => store.upsert('memory', { id: page.id, ...inferred }, { memoryFreshnessBackfill: true }))
    count += 1
  }
  return count
}
