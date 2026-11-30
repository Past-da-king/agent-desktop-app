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
  check?: (page: MemoryRow) => Promise<ReconcileVerdict>
  checkBatch?: (pages: MemoryRow[]) => Promise<ReconcileVerdict[]>
  notify: (page: MemoryRow, verdict: ReconcileVerdict) => void | Promise<void>
  log?: (message: string) => void
  record?: (page: MemoryRow, verdict: ReconcileVerdict) => void
  lastAttempt?: (id: string) => number
  now?: () => number
  limit?: number
}

/** A bounded pass. All model outputs are data; only this code writes the page. */
export async function reconcileMemory(deps: ReconcilerDeps, ids?: string[]): Promise<ReconcileVerdict[]> {
  const now = deps.now ?? Date.now
  const candidates = (await deps.store.list('memory'))
    .filter((p) => p.status !== 'closed' && !isSuperseded(p) && freshnessOf(p, new Date(now())).stale && (ids === undefined || ids.includes(p.id)))
    .sort((a, b) => (deps.lastAttempt?.(a.id) ?? 0) - (deps.lastAttempt?.(b.id) ?? 0))
  const project = candidates[0]?.project ?? ''
  const selected = candidates.filter((page) => (page.project ?? '') === project).slice(0, Math.min(10, Math.max(0, deps.limit ?? 10)))
  if (selected.length === 0) return []
  const versions = new Map(selected.map((page) => [page.id, deps.store.memoryHistory?.(page.id)[0]?.n]))
  const checked = deps.checkBatch !== undefined ? await deps.checkBatch(selected) : await Promise.all(selected.map((page) => deps.check!(page)))
  const results: ReconcileVerdict[] = []
  for (const page of selected) {
    const verdict = checked.find((entry) => entry.id === page.id)
    if (verdict === undefined) continue
    if (verdict.id !== page.id || !['confirmed', 'changed', 'closed', 'unverifiable'].includes(verdict.outcome) || typeof verdict.evidence !== 'string' || typeof verdict.source !== 'string' || typeof verdict.important !== 'boolean') continue
    if (verdict.outcome === 'unverifiable' || !verdict.source.trim() || !verdict.evidence.trim()) {
      deps.log?.(`reconciler: ${page.id}: ${verdict.evidence || 'unverifiable'}`)
      deps.record?.(page, verdict)
      results.push(verdict)
      continue
    }
    if (verdict.outcome === 'changed' && (!verdict.newBody?.trim() || !verdict.newTitle?.trim())) continue
    const current = await deps.store.get('memory', page.id)
    const version = versions.get(page.id)
    if (current === null || version === undefined || current.updatedAt !== page.updatedAt || isSuperseded(current) || current.status === 'closed') continue
    const patch = verdict.outcome === 'changed'
      ? { title: verdict.newTitle, body: verdict.newBody }
      : verdict.outcome === 'closed' ? { status: 'closed' as const, closedAt: now() } : {}
    try {
      await asWriter('reconciler', `reconciler: ${verdict.evidence}`, () => deps.store.upsert('memory', { id: page.id, ...patch, source: verdict.source, verifiedAt: new Date(now()).toISOString() }, { memoryVersion: version }))
    } catch (error) {
      if (error instanceof Error && error.message === 'Memory changed during reconciliation') continue
      throw error
    }
    results.push(verdict)
    deps.record?.(page, verdict)
    if (verdict.important && (verdict.outcome === 'changed' || verdict.outcome === 'closed')) await deps.notify(page, verdict)
  }
  return results
}
