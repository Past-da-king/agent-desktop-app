/**
 * IPC channels for long-term memory (New Chat filing, past chats, the import and the end-of-day pass). Kept apart
 * from channels.ts so this feature adds one file instead of reflowing the shared one.
 */
export const MEMORY_CHANNELS = {
  freshnessList: 'agent:memory.freshness.list',
  freshnessMarkVerified: 'agent:memory.freshness.markVerified',
  freshnessRestore: 'agent:memory.freshness.restore',
  reconcileAvailable: 'agent:memory.reconcile.available',
  newChat: 'agent:memory.newChat',
  retrySave: 'agent:memory.retrySave',
  pickImport: 'agent:memory.pickImport',
  previewImport: 'agent:memory.previewImport',
  runImport: 'agent:memory.runImport',
  searchChats: 'agent:memory.searchChats',
  runDaily: 'agent:memory.runDaily',
  upkeep: 'agent:memory.upkeep',
  undoChange: 'agent:memory.undoChange',
  previewTidy: 'agent:memory.previewTidy',
  startTidy: 'agent:memory.startTidy',
  stopTidy: 'agent:memory.stopTidy',
  tidyState: 'agent:memory.tidyState',
  undoTidy: 'agent:memory.undoTidy',
} as const

/** Optional handler supplied by the reconciler when it is installed. */
export const MEMORY_RECONCILE_RUN = 'agent:memory.reconcile.run'

export const MEMORY_EVENTS = {
  upkeep: 'agent:evt:memory.upkeep',
  tidy: 'agent:evt:memory.tidy',
} as const
