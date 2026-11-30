import type { MemoryRow } from '@agent/core'
import type { DataStore } from '../runtime/data'
import { freshnessOf, isSuperseded } from './freshness'
import { asWriter } from './history'

export interface ReconcileVerdict {
  id: string
  outcome: 'confirmed' | 'changed' | 'closed' | 'unverifiable'
  newTitle?: string
  newBody?: string
  source: string
  evidence: string
  important: boolean
}

export interface ReconcilerDeps {
  store: DataStore
  check: (page: MemoryRow) => Promise<ReconcileVerdict>
  notify: (page: MemoryRow, verdict: ReconcileVerdict) => void | Promise<void>
  log?: (message: string) => void
  now?: () => number
  limit?: number
}

/** A bounded pass. All model outputs are data; only this code writes the page. */
export async function reconcileMemory(deps: ReconcilerDeps, ids?: string[]): Promise<ReconcileVerdict[]> {
  const now = deps.now ?? Date.now
  const selected = (await deps.store.list('memory'))
    .filter((p) => p.status !== 'closed' && !isSuperseded(p) && freshnessOf(p, new Date(now())).stale && (ids === undefined || ids.includes(p.id)))
    .slice(0, Math.min(20, Math.max(0, deps.limit ?? 10)))
  const results: ReconcileVerdict[] = []
  for (const page of selected) {
    let verdict: ReconcileVerdict
    try { verdict = await deps.check(page) } catch (error) {
      deps.log?.(`reconciler: ${page.id}: ${String(error)}`)
      continue
    }
    if (verdict.id !== page.id || !['confirmed', 'changed', 'closed', 'unverifiable'].includes(verdict.outcome) || typeof verdict.evidence !== 'string' || typeof verdict.source !== 'string' || typeof verdict.important !== 'boolean') continue
    if (verdict.outcome === 'unverifiable' || !verdict.source.trim() || !verdict.evidence.trim()) {
      deps.log?.(`reconciler: ${page.id}: ${verdict.evidence || 'unverifiable'}`)
      results.push(verdict)
      continue
    }
    if (verdict.outcome === 'changed' && (!verdict.newBody?.trim() || !verdict.newTitle?.trim())) continue
    const current = await deps.store.get('memory', page.id)
    if (current === null || current.updatedAt !== page.updatedAt || isSuperseded(current) || current.status === 'closed') continue
    const patch = verdict.outcome === 'changed'
      ? { title: verdict.newTitle, body: verdict.newBody }
      : verdict.outcome === 'closed' ? { status: 'closed' as const, closedAt: now() } : {}
    await asWriter('reconciler', `reconciler: ${verdict.evidence}`, () => deps.store.upsert('memory', { id: page.id, ...patch, source: verdict.source, verifiedAt: new Date(now()).toISOString() }))
    results.push(verdict)
    if (verdict.important && (verdict.outcome === 'changed' || verdict.outcome === 'closed')) await deps.notify(page, verdict)
  }
  return results
}
