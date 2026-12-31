/**
 * The app's local database. One generic `rows` table holds every synced entity, so the sync code
 * never has to know a row's shape (PLAN.md 4.1). Implements `SyncStore` for the shared engine.
 *
 * A `local` flag marks rows written on this device and not yet acknowledged by the server. Rows
 * applied from another device are stored with `local = 0`, so a pull never pushes itself back.
 * The flag is the one addition to the schema in PLAN.md 4.1; the columns it names are unchanged.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

import { isDiskFullError } from '@agent/core'
import { guardDiskWrites } from './db-disk-guard'
import {
  Hlc,
  compareStamps,
  decodeStamp,
  encodeStamp,
  isEntityName,
  type Change,
  type DataChange,
  type EntityMap,
  type EntityName,
  type ListWhere,
  type MemoryVersion,
  type RowInput,
  type SyncStore,
} from '@agent/core'

import { phoneKeepsChatRow } from '../shared/device-feed'
import { lightRow } from '../shared/light-row'
import { filterRows } from '../shared/list-where'
import { ReadTooLarge, pageBounds } from './list-limits'
import { DEVICE_MAX_BYTES, DEVICE_MAX_ROWS, isLiveHelper, isOpenCard } from '../shared/device-list'
import { changedFields, currentWriter, versionFields, type MemoryWriter } from './memory/history'
import { redactDeep } from './vault/redact'
import { cardWinners, withWinners } from './runtime/card-claim'
import { cleanRoles } from './devices/facts'
import type { DeviceRole } from './devices/types'
import { SENDER_UNKNOWN, limitedWrite, standingOf, type Standing } from './devices/sync-policy'
import { startCheckpointWorker, type Checkpointer } from './db-checkpoint'
import { DbReader, type RawRow, type ReadOptions } from './db-reader'

interface StoredRow {
  cid: string
  stamp: string
  deleted: boolean
  payload: Record<string, unknown>
  /** The row was brought back after a delete (an explicit restore) and has not been deleted since. */
  restored?: boolean
  /** An old step made light (archiveSlice): the payload here is its full body, kept in `bodies`. */
  archived?: boolean
}

/** One read the store made: what it asked, how much came back, how long it took and on which thread. */
export interface ReadNote {
  at: number
  what: string
  caller: string
  rows: number
  bytes: number
  ms: number
  thread: 'worker' | 'main'
  capped?: boolean
}

/** A change as listeners hear it: the row as it is now, a deleted id, or a reset (read the list again). */
export type StoreChange = DataChange
export type StoreChangeListener = (change: StoreChange) => void

/** Up to this many rows in one batch or sync are announced one by one; more becomes one reset per entity. */
const MAX_SINGLE_CHANGES = 40

/**
 * A reset carries its changes (DataChange.batch) up to this many, so a window holding the list applies them instead
 * of reading the whole entity again. Past it (a first sync, an import), the list is read again.
 */
const MAX_BATCH_CHANGES = 5000

/** Rows read per slice when a device's chat list is built, so no one slice holds the event loop for long. */
const SLICE_ROWS = 500
// SQLite projects an empty sentinel for a single oversized row, before it crosses the JS boundary.
const PAGE_FIELDS = `cid, stamp, deleted, CASE WHEN octet_length(payload) <= ${DEVICE_MAX_BYTES} THEN payload ELSE '' END AS payload`
const PAGE_SCAN_BYTES = DEVICE_MAX_BYTES * 4

/** How many of the newest rows the walk looks through before the quiet chats are read by their own index. */
const WALK_ROWS = 6000

/** How far a page of the main chat looks back through other rows before it gives up. */
const PAGE_WALK_ROWS = 40_000

/**
 * A chat row's chat, read inside SQLite: `meta` is JSON text inside the payload JSON. Rows of the first chat carry
 * no tag. Only well-formed meta is looked into, so a damaged row never breaks a query.
 */
const CHAT_SQL = "CASE WHEN json_valid(json_extract(payload, '$.meta')) THEN json_extract(json_extract(payload, '$.meta'), '$.chat') END"

/**
 * A chat row's chat as one value, 'main' for an untagged row (as chatOfPayload reads it), so every chat, the first
 * one included, is one equality on the chat index.
 */
const CHAT_KEY =
  "COALESCE(NULLIF(CASE WHEN json_valid(json_extract(payload, '$.meta')) AND json_type(json_extract(payload, '$.meta'), '$.chat') = 'text' THEN json_extract(json_extract(payload, '$.meta'), '$.chat') END, ''), 'main')"

const KIND_SQL = "json_extract(payload, '$.kind')"
const STATUS_SQL = "json_extract(payload, '$.status')"
const CREATED_SQL = "json_extract(payload, '$.createdAt')"

/**
 * Rows read per slice by a whole-entity list, with a yield between slices: reading 60,000 chat rows (hundreds of MB)
 * in one go held the main thread for seconds and Windows showed "Not responding" (28 Oct 2026).
 */
const LIST_SLICE_ROWS = 1000

/** Longest stretch of store calls before the event loop gets a turn (Store.turn). */
const STORE_SLICE_MS = 30

/**
 * A write reached a row that was deleted (its tombstone is still there). A write that only updates a row must never
 * bring a deleted row back: the caller catches this and drops its write. Bringing a row back is a decision, made
 * with `upsert(entity, row, { restore: true })`.
 */
export class RowDeletedError extends Error {
  constructor(
    readonly entity: string,
    readonly rowId: string,
  ) {
    super(`The ${entity} ${rowId} was deleted.`)
    this.name = 'RowDeletedError'
  }
}

export const ENTITY_NAMES: readonly EntityName[] = ['chat_item', 'turn', 'memory', 'goal', 'task', 'trigger', 'project', 'device', 'device_command', 'turn_lease', 'job', 'prompt_rule', 'wakeup', 'miniapp', 'pref']

/** Versions kept per memory page; the oldest go first. */
const MAX_VERSIONS = 300

const UPDATED_AT_ENTITIES: ReadonlySet<EntityName> = new Set(['memory', 'task', 'prompt_rule'])

/**
 * Whole lists of these are kept in memory (as stored, parsed afresh on every read) until a write to the entity.
 * Every turn and every helper start lists memory, goals, tasks, projects and rules; their rows sit scattered through
 * a 450 MB file, and on a starved disk one list of 521 memory pages took 0.2 to 1 s on the main thread (30 Oct
 * 2026). Chat rows and turns are far too big and are never held.
 */
const LIST_CACHED: ReadonlySet<EntityName> = new Set(ENTITY_NAMES.filter((each) => each !== 'chat_item' && each !== 'turn'))
/**
 * Filtered reads of these are answered from the held list (the scheduler, the offload scan and the job beats read
 * them every few seconds). Device commands and turn leases are written too often to hold and have their own index.
 */
const WHERE_FROM_LIST: ReadonlySet<EntityName> = new Set(['memory', 'goal', 'task', 'trigger', 'project', 'device', 'job', 'prompt_rule', 'wakeup', 'miniapp', 'pref'])

/**
 * Most chat rows one listWhere returns unless it says `all`: the newest ones. An unbounded read of every step (72,773
 * rows, 279 MB) held the main thread for 54 s on 30 Oct 2026. A read that hits this says so in main.log.
 */
export const LIST_WHERE_CAP = 10_000
/** Past this many rows a list keeps the order SQLite gave it: sorting it again would itself hold the main thread. */
const SORT_ROWS_MAX = 5_000
/** How far ahead of ours the clock of a device that is not a brain may be and still be followed. */
const LIMITED_CLOCK_LEAD_MS = 5 * 60_000
/** Up to this many rows are parsed in one go, without an async step. */
const PARSE_AT_ONCE = 200
/** Longest stretch of parsing or mapping rows on the main thread before the event loop gets a turn. */
const READ_SLICE_MS = 6
/** Reads kept for the watchdog's report and for tests. */
const READS_KEPT = 40
/** A read at least this long is kept for the watchdog. */
const READ_NOTE_MS = 30
/** A read at least this long goes to main.log (at most every 10 s), whichever thread it ran on. */
const READ_LOG_MS = 1_000

/** A step with an output or input this long is worth moving out of its row. */
const ARCHIVE_MIN_BYTES = 4_000
const ARCHIVE_AGE_MS = 3 * 24 * 3_600_000
const ARCHIVE_SLICE_ROWS = 25
/** A new chat row follows the newest one up to this far ahead of our clock (a further one is a broken clock). */
const CHAT_FOLLOW_MAX_MS = 24 * 3_600_000

export class Store implements SyncStore {
  readonly deviceId: string
  private readonly db: DatabaseSync
  private readonly hlc: Hlc
  private readonly now: () => number
  private readonly listeners = new Set<StoreChangeListener>()
  private closed = false
  private readonly file: string
  private checkpointer: Checkpointer | null = null
  /** While a batch runs, changes are collected here and announced once at the end. */
  private batching: StoreChange[] | null = null
  /** Whole lists of the small entities as stored (LIST_CACHED), dropped on any write to the entity. */
  private readonly listCache = new Map<EntityName, Array<Record<string, SQLOutputValue>>>()
  /** Inside an open transaction nothing is cached (it may still roll back). */
  private inTransaction = false
  /** Reads of the big tables run here, off the main thread (db-reader.ts), once startReader has run. */
  private reader: DbReader | null = null
  private readonly readNotes: ReadNote[] = []
  private readLog: ((line: string, detail?: Record<string, unknown>) => void) | null = null
  private readLoggedAt = 0
  private archiveTimer: ReturnType<typeof setTimeout> | null = null
  /** The newest chat row's createdAt (any device's), read once and then kept as rows land; null until read. */
  private newestChatAt: number | null = null
  /** Told when a write fails because the disk is full (27 Nov 2026: the app must know, not just the caller). */
  private diskFull: ((error: unknown) => void) | null = null

  /** Claim one completed project turn on this node, surviving restart. */
  async claimProjectTurnForward(chat: string, turn: string, rowId: string): Promise<boolean> {
    const result = this.db.prepare('INSERT OR IGNORE INTO project_turn_forwards(chat_id, turn_id, row_id) VALUES (?, ?, ?)').run(chat, turn, rowId)
    return Number(result.changes) === 1
  }

  async releaseProjectTurnForward(chat: string, turn: string): Promise<void> {
    this.db.prepare('DELETE FROM project_turn_forwards WHERE chat_id = ? AND turn_id = ?').run(chat, turn)
  }

  constructor(file: string, clock: () => number = Date.now) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.now = clock
    // Every write goes through the guard: a full disk is noticed once and reported, whatever started the write, and
    // the caller still gets the error it expects (db-disk-guard.ts).
    this.db = guardDiskWrites(new DatabaseSync(file), (error) => this.diskFull?.(error))
    this.db.exec('PRAGMA journal_mode = WAL')
    // Writes run on the main thread. FULL synced the log on every commit, and one write on a busy disk took up to
    // 1.4 s (30 Oct 2026 hangs). NORMAL in WAL mode syncs only at checkpoints: never corrupt, at worst the last
    // moments before a power cut are lost. A larger page cache keeps the indexes in memory when the system is short
    // of it and the file cache is gone.
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA cache_size = -32768')
    this.db.exec('PRAGMA journal_size_limit = 67108864')
    this.file = file
    const hadLog = this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'change_log'").get() !== undefined
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_turn_forwards(chat_id TEXT NOT NULL, turn_id TEXT NOT NULL, row_id TEXT NOT NULL, PRIMARY KEY(chat_id, turn_id));
      CREATE TABLE IF NOT EXISTS rows(
        entity TEXT NOT NULL,
        cid TEXT NOT NULL,
        stamp TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        local INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(entity, cid)
      );
      CREATE INDEX IF NOT EXISTS rows_stamp ON rows(stamp);
      CREATE INDEX IF NOT EXISTS rows_created ON rows(entity, ${CREATED_SQL});
      -- One index per filter, each ending in the created-at, so a filtered list is an index range (28 Oct 2026).
      -- The single-column ones they replace were never picked: SQLite preferred rows_created for the ORDER BY and
      -- scanned every chat row (240 MB) on each query. listWhere names its index (INDEXED BY) so that never returns.
      DROP INDEX IF EXISTS rows_thread;
      DROP INDEX IF EXISTS rows_kind;
      DROP INDEX IF EXISTS rows_chat;
      CREATE INDEX IF NOT EXISTS rows_thread_at ON rows(entity, json_extract(payload, '$.thread'), ${CREATED_SQL});
      CREATE INDEX IF NOT EXISTS rows_kind_at ON rows(entity, ${KIND_SQL}, ${CREATED_SQL});
      CREATE INDEX IF NOT EXISTS rows_chat_kind_at ON rows(entity, ${CHAT_KEY}, ${KIND_SQL}, ${CREATED_SQL});
      -- Device commands and turn leases are polled by status every few seconds; read the open ones, not the history.
      CREATE INDEX IF NOT EXISTS rows_status_at ON rows(entity, ${STATUS_SQL}, ${CREATED_SQL});
      -- Full bodies of old finished steps whose row was made light (archiveSlice): never read by a list.
      CREATE TABLE IF NOT EXISTS bodies(entity TEXT NOT NULL, cid TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(entity, cid));
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_versions(
        memory_id TEXT NOT NULL,
        n INTEGER NOT NULL,
        at INTEGER NOT NULL,
        by TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        changed TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        PRIMARY KEY(memory_id, n)
      );
      CREATE TABLE IF NOT EXISTS change_log(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entity TEXT NOT NULL,
        cid TEXT NOT NULL,
        via TEXT NOT NULL DEFAULT '',
        UNIQUE(entity, cid)
      );
    `)
    // A row brought back after a delete says so, so another replica lets it beat the tombstone (added 14 Nov 2026).
    if (!this.db.prepare('PRAGMA table_info(rows)').all().some((column) => column['name'] === 'restored')) {
      this.db.exec('ALTER TABLE rows ADD COLUMN restored INTEGER NOT NULL DEFAULT 0')
    }
    // The change log (docs/devices-protocol.md s7) starts with every row there is, so a new peer gets them all.
    if (!hadLog) this.db.exec("INSERT OR REPLACE INTO change_log(entity, cid, via) SELECT entity, cid, '' FROM rows ORDER BY stamp")

    const existing = this.kv('device_id')
    if (existing === null) {
      const generated = randomUUID()
      this.setKv('device_id', generated)
      this.deviceId = generated
    } else {
      this.deviceId = existing
    }
    // A process that died between claiming and writing its deterministic message can retry on recovery.
    this.db.exec("DELETE FROM project_turn_forwards WHERE NOT EXISTS (SELECT 1 FROM rows WHERE entity = 'chat_item' AND cid = project_turn_forwards.row_id AND deleted = 0)")
    this.hlc = new Hlc(this.deviceId, clock)
  }

  // ---- reading ----

  async list<E extends EntityName>(entity: E): Promise<Array<EntityMap[E]>> {
    this.assertEntity(entity)
    await this.turn()
    const rows = (await this.readEntitySliced(entity)).filter((row) => !row.deleted)
    const ordered = rows.length > SORT_ROWS_MAX ? rows : sortedRows(rows, false)
    if (entity === 'device') for (const row of ordered) row.payload = devicePayload(row.payload)
    return rowsOut<EntityMap[E]>(ordered)
  }

  /**
   * Every row of an entity as the window lists it (shared/light-row.ts lightRow): for chat rows the read workers cut
   * each run's outputs before the rows come back, so the main thread neither receives nor parses what the list throws
   * away (26 Nov 2026: the window's first chat list read 566 MB in 11 s). Same rows, same order, same content as
   * lightRow over list(); without the workers it is list() (the caller applies lightRow as before).
   */
  async listLight<E extends EntityName>(entity: E): Promise<Array<EntityMap[E]>> {
    this.assertEntity(entity)
    if (entity !== 'chat_item' || !this.canUseReader()) return this.list(entity)
    await this.turn()
    const parsed: StoredRow[] = []
    const sql = `SELECT cid, stamp, deleted, payload FROM rows INDEXED BY rows_created WHERE entity = ? ORDER BY ${CREATED_SQL}, stamp`
    const done = await this.readInWorker(sql, [entity], `list ${entity} (light)`, null, (row) => parsed.push(storedFromRaw(row)), undefined, { light: true })
    if (!done) return this.list(entity)
    const rows = parsed.filter((row) => !row.deleted)
    const ordered = rows.length > SORT_ROWS_MAX ? rows : sortedRows(rows, false)
    return rowsOut<EntityMap[E]>(ordered)
  }

  /**
   * Every row of an entity, read along the primary key in slices with a yield between them, so a big table never
   * holds the event loop (the window, the devices link, timers) for more than a slice.
   */
  private async readEntitySliced(entity: EntityName): Promise<StoredRow[]> {
    const held = this.listCache.get(entity)
    if (held !== undefined) return held.length <= PARSE_AT_ONCE ? held.map(rowFromSql) : parseSliced(held)
    const writesBefore = this.writes
    if (this.canUseReader()) {
      const big = !LIST_CACHED.has(entity)
      // The big tables come in store order from the created-at index, so they need no sort of 80,000 rows here.
      const sql = big
        ? `SELECT cid, stamp, deleted, payload FROM rows INDEXED BY rows_created WHERE entity = ? ORDER BY ${CREATED_SQL}, stamp`
        : 'SELECT cid, stamp, deleted, payload FROM rows WHERE entity = ?'
      const raw: Array<Record<string, SQLOutputValue>> = []
      const parsed: StoredRow[] = []
      const done = await this.readInWorker(sql, [entity], `list ${entity}`, null, (row) => {
        if (big) parsed.push(storedFromRaw(row))
        else raw.push({ cid: row[0], stamp: row[1], deleted: row[2], payload: row[3] })
      })
      if (done) {
        if (big) return parsed
        if (!this.inTransaction && this.batching === null && this.writes === writesBefore) this.listCache.set(entity, raw)
        return raw.length <= PARSE_AT_ONCE ? raw.map(rowFromSql) : parseSliced(raw)
      }
    }
    const slice = this.db.prepare('SELECT cid, stamp, deleted, payload FROM rows WHERE entity = ? AND cid > ? ORDER BY cid LIMIT ?')
    const raw: Array<Record<string, SQLOutputValue>> = []
    let after = ''
    for (;;) {
      const rows = slice.all(entity, after, LIST_SLICE_ROWS)
      for (const row of rows) raw.push(row)
      const last = rows[rows.length - 1]
      if (rows.length < LIST_SLICE_ROWS || last === undefined) break
      after = stringField(last['cid'])
      await yieldNow()
    }
    // Kept only when nothing was written while it was read (between slices) and no transaction is open.
    if (LIST_CACHED.has(entity) && !this.inTransaction && this.batching === null && this.writes === writesBefore) this.listCache.set(entity, raw)
    return raw.length <= PARSE_AT_ONCE ? raw.map(rowFromSql) : parseSliced(raw)
  }

  /** The worker may read only what is committed; anything inside an open transaction reads on this connection. */
  private canUseReader(): boolean {
    return this.reader !== null && this.reader.usable && !this.inTransaction && this.batching === null
  }

  /**
   * A query in a worker, its rows handed over a small chunk at a time. False when no worker could do it (the caller
   * reads on this connection instead), so a failed worker costs a slow read, never a lost one.
   */
  private async readInWorker(
    sql: string,
    args: Array<string | number>,
    what: string,
    asked: { stack?: string } | null,
    onRow: (row: RawRow) => void,
    capped?: (rows: number) => boolean,
    options: ReadOptions = {},
  ): Promise<boolean> {
    const reader = this.reader
    if (reader === null || !reader.usable) return false
    this.reading += 1
    try {
      const stats = await reader.read(
        sql,
        args,
        (rows) => {
          for (const row of rows) onRow(row)
        },
        options,
      )
      this.noteRead({ at: Date.now(), what, caller: '', rows: stats.rows, bytes: stats.bytes, ms: Math.round(stats.ms), thread: 'worker', ...(capped?.(stats.rows) === true ? { capped: true } : {}) }, asked)
      return true
    } catch (error) {
      if (this.closed || error instanceof ReadTooLarge) throw error
      this.readLog?.('A read in the worker failed; reading on the main connection', { what, why: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      this.reading -= 1
    }
  }

  /** Reads a worker has not answered yet. */
  private reading = 0

  /** Waits (up to `ms`) for those, so a stop does not close the database under a background read. */
  async settleReads(ms: number): Promise<void> {
    const until = Date.now() + ms
    while (this.reading > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  /** Keeps a slow read for the watchdog's report, and says so in main.log when it is very slow or hit the cap. */
  private noteRead(note: ReadNote, asked: { stack?: string } | null = null): void {
    if (note.ms >= READ_NOTE_MS || note.capped === true) {
      note.caller = callerOf(asked?.stack)
      this.readNotes.push(note)
      if (this.readNotes.length > READS_KEPT) this.readNotes.shift()
    }
    if ((note.ms >= READ_LOG_MS || note.capped === true) && Date.now() - this.readLoggedAt > 10_000) {
      this.readLoggedAt = Date.now()
      this.readLog?.(note.thread === 'worker' ? 'Slow read (off the main thread)' : 'Slow read on the main thread', { ...note })
    }
  }

  /** The slow reads since `since` (epoch ms), newest last: what the watchdog puts beside its stacks. */
  recentReads(since = 0): ReadNote[] {
    return this.readNotes.filter((note) => note.at >= since)
  }

  /**
   * One tiny read through the same queue every list and link waits in (the read workers, else this connection):
   * resolves when it came back. The freeze supervisor's deep health check (devices/service.ts deepHealth) uses it.
   */
  async probe(): Promise<void> {
    if (this.closed) throw new Error('Store closed')
    const reader = this.reader
    if (reader !== null && reader.usable) {
      await reader.read("SELECT 'probe' AS cid, '' AS stamp, 0 AS deleted, '' AS payload", [], () => undefined)
      return
    }
    this.db.prepare('SELECT 1 AS x').get()
  }

  /** Starts the read workers (db-reader.ts). Without them, as in tests, reads stay on this connection. */
  startReader(options: { log?: (line: string, detail?: Record<string, unknown>) => void; size?: number } = {}): boolean {
    this.readLog = options.log ?? null
    if (this.closed || this.reader !== null || this.file === ':memory:' || this.file === '') return false
    this.reader = new DbReader({
      file: this.file,
      ...(options.size === undefined ? {} : { size: options.size }),
      onFail: (why) => options.log?.('Read workers stopped; reads run on the main connection again', { why }),
    })
    return true
  }

  /** Writes so far (a list read across slices is cached only if none happened meanwhile). */
  private writes = 0

  /**
   * Store work chained without a break (a dozen helpers each writing a step, every await resolving at once) held the
   * main thread for 0.6 s and more at a time, so the window's calls waited (30 Oct 2026). Once a stretch of store
   * calls passes STORE_SLICE_MS the next one first gives the event loop a turn. Never inside a transaction.
   */
  private sliceStart = 0
  private sliceArmed = false

  private async turn(): Promise<void> {
    if (this.batching !== null || this.inTransaction) return
    const now = performance.now()
    if (!this.sliceArmed) {
      this.sliceArmed = true
      this.sliceStart = now
      setImmediate(() => {
        this.sliceArmed = false
      })
      return
    }
    if (now - this.sliceStart < STORE_SLICE_MS) return
    await yieldNow()
  }

  /** One commit for a row and its change-log entry (two commits before), unless a transaction is already open. */
  private oneCommit<T>(work: () => T): T {
    if (this.batching !== null || this.inTransaction) return work()
    this.db.exec('BEGIN')
    this.inTransaction = true
    try {
      const out = work()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // SQLite rolls some failures back by itself (a full disk, SQLITE_FULL, does): a rollback with nothing left to
        // roll back must never replace the reason the write failed (27 Nov 2026: the phone was shown "cannot rollback
        // - no transaction is active" instead of "database or disk is full").
      }
      this.dropList(null)
      throw error
    } finally {
      this.inTransaction = false
    }
  }

  private dropList(entity: EntityName | null): void {
    this.writes++
    if (entity === null) this.listCache.clear()
    else this.listCache.delete(entity)
  }

  /**
   * The chat rows a linked device needs: the newest `perChat` rows of every chat (the main chat and each project
   * chat), plus every card still waiting for an answer and the helpers working now, oldest first. The table is
   * walked newest first in slices along the created-at index, yielding between slices, so the event loop (and the link's pongs) is never held for more than a few milliseconds and the
   * rest of the table is never parsed.
   */
  async listChatItemsForDevice(perChat: number, now: number = Date.now()): Promise<Array<EntityMap['chat_item']>> {
    const want = Math.max(1, Math.floor(perChat))
    // The chats that exist, from the chat index alone (no row is parsed).
    const counts = new Map<string, number>([['main', 0]])
    for (const row of this.db.prepare(`SELECT DISTINCT ${CHAT_KEY} AS chat FROM rows INDEXED BY rows_chat_kind_at WHERE entity = 'chat_item' LIMIT ${DEVICE_MAX_ROWS + 1}`).all()) {
      const chat = row['chat']
      if (typeof chat === 'string' && chat !== '') counts.set(chat, 0)
      if (counts.size > DEVICE_MAX_ROWS) throw new ReadTooLarge()
    }
    const picked = new Map<string, StoredRow>()
    let bytes = 0
    const keep = (row: StoredRow): void => {
      if (picked.has(row.cid)) return
      bytes += Buffer.byteLength(JSON.stringify(row.payload))
      if (bytes > PAGE_SCAN_BYTES || picked.size >= DEVICE_MAX_ROWS) throw new ReadTooLarge()
      picked.set(row.cid, row)
    }
    const sliceSql = `SELECT ${PAGE_FIELDS} FROM rows WHERE entity = 'chat_item' AND deleted = 0 AND json_extract(payload, '$.createdAt') <= ? ORDER BY json_extract(payload, '$.createdAt') DESC, stamp DESC LIMIT ?`
    let at = Number.MAX_SAFE_INTEGER
    let scanned = 0
    const done = new Set<string>()
    for (;;) {
      const rows = await this.readQuery(sliceSql, [at, SLICE_ROWS], 'device chat list')
      let fresh = 0
      for (const row of rows) {
        if (done.has(row.cid)) continue
        done.add(row.cid)
        fresh += 1
        const chat = chatOfPayload(row.payload)
        const n = counts.get(chat) ?? 0
        if (n >= want) continue
        counts.set(chat, n + 1)
        keep(row)
      }
      const last = rows[rows.length - 1]
      scanned += rows.length
      if (rows.length < SLICE_ROWS || fresh === 0 || last === undefined || scanned >= WALK_ROWS || [...counts.values()].every((n) => n >= want)) break
      at = numberField(last.payload.createdAt)
      await yieldNow()
    }
    // A chat that has gone quiet is not in the recent walk: its own rows come by the chat index (small by nature).
    for (const [chat, n] of counts) {
      if (n >= want || chat === 'main') continue
      const own = await this.readQuery(
        `SELECT ${PAGE_FIELDS} FROM rows INDEXED BY rows_chat_kind_at WHERE entity = 'chat_item' AND deleted = 0 AND ${CHAT_KEY} = ? ORDER BY ${CREATED_SQL} DESC, stamp DESC LIMIT ?`,
        [chat, want],
        'device chat list (quiet chat)',
      )
      for (const row of sortedRows(own, true).slice(0, want)) keep(row)
      await yieldNow()
    }
    const waiting = await this.readQuery(
      `SELECT ${PAGE_FIELDS} FROM rows INDEXED BY rows_kind_at WHERE entity = 'chat_item' AND deleted = 0 AND ${KIND_SQL} IN ('question', 'approval', 'helper') ORDER BY ${CREATED_SQL} DESC LIMIT ${DEVICE_MAX_ROWS}`,
      [],
      'device chat list (cards)',
    )
    for (const row of waiting) {
      if (picked.has(row.cid)) continue
      if (isOpenCard(row.payload) || isLiveHelper(row.payload, now)) keep(row)
    }
    return sortedRows([...picked.values()], false).map((row) => ({ id: row.cid, ...row.payload }) as EntityMap['chat_item'])
  }

  /**
   * A page of the main chat for a phone: the newest `limit` rows created before `before` (a created-at, or none for the
   * newest), oldest first, leaving out what a phone never shows row by row (a helper's steps, other chats' lines).
   * Walks the created-at index in slices and yields between them, like listChatItemsForDevice.
   */
  async phoneChatPage(before: number | undefined, limit: number, after?: number, offset = 0): Promise<{ rows: Array<EntityMap['chat_item']>; more: boolean; next?: number }> {
    const want = Math.min(200, pageBounds({ limit, offset }).limit)
    let keptBytes = 0
    const floor = after === undefined || !Number.isFinite(after) ? Number.NEGATIVE_INFINITY : after
    const sliceSql = `SELECT ${PAGE_FIELDS} FROM rows WHERE entity = 'chat_item' AND deleted = 0 AND json_extract(payload, '$.createdAt') < ? AND json_extract(payload, '$.createdAt') > ? ORDER BY json_extract(payload, '$.createdAt') DESC, stamp DESC LIMIT ?`
    let at = before === undefined ? Number.MAX_SAFE_INTEGER : before
    const out: StoredRow[] = []
    let scanned = 0
    let more = false
    let next: number | undefined
    for (;;) {
      const rows = await this.readQuery(sliceSql, [at, floor === Number.NEGATIVE_INFINITY ? -1 : floor, SLICE_ROWS], 'phone chat page')
      for (const row of rows) {
        if (!phoneKeepsChatRow(row.payload as { kind?: unknown; meta?: unknown })) continue
        if (offset > 0) { offset--; continue }
        if (out.length >= want) {
          more = true
          break
        }
        keptBytes += Buffer.byteLength(JSON.stringify(row.payload))
        if (keptBytes > PAGE_SCAN_BYTES) throw new ReadTooLarge()
        out.push(row)
      }
      const last = rows[rows.length - 1]
      scanned += rows.length
      if (more || rows.length < SLICE_ROWS || last === undefined) break
      at = numberField(last.payload.createdAt)
      if (scanned >= PAGE_WALK_ROWS) {
        // The walk stopped on a long stretch of rows a phone never shows (a helper's steps): there may be more past
        // it, and the next page starts where this walk stopped, not at the oldest row the phone got (8 Dec 2026: it
        // said "no more" there, so a hole behind such a stretch could never be filled).
        more = true
        next = at
        break
      }
      await yieldNow()
    }
    const page = sortedRows(out, false).map((row) => ({ id: row.cid, ...row.payload }) as EntityMap['chat_item'])
    if (more && next === undefined) next = numberField(page[0]?.createdAt)
    return { rows: page, more, ...(next === undefined ? {} : { next }) }
  }

  /**
   * The rows that match, read inside SQLite (indexed), instead of every row of the entity parsed and filtered in
   * JavaScript: a conversation's own turns, a chat's dividers, the newest user message.
   */
  async listWhere<E extends EntityName>(entity: E, where: ListWhere): Promise<Array<EntityMap[E]>> {
    this.assertEntity(entity)
    // Who asked, kept for the log: a stack taken here is the caller's (after an await it would not be). Formatted
    // only if the read turns out slow.
    const asked: { stack?: string } = {}
    Error.captureStackTrace(asked, this.listWhere)
    await this.turn()
    if (WHERE_FROM_LIST.has(entity) && !this.inTransaction && this.batching === null) return filterRows(await this.list(entity), where)
    const query = listWhereSql(entity, where)
    if (query === null) return []
    const capped = entity === 'chat_item' && where.limit === undefined && where.all !== true
    const what = `listWhere ${entity} ${JSON.stringify(where)}`
    const rows: StoredRow[] = []
    const inWorker =
      this.canUseReader() &&
      (await this.readInWorker(
        query.sql,
        query.args,
        what,
        asked,
        (row) => {
          rows.push(storedFromRaw(row))
        },
        (n) => capped && n >= LIST_WHERE_CAP,
      ))
    if (!inWorker) {
      const started = performance.now()
      const raw = this.db.prepare(query.sql).all(...query.args)
      for (const row of raw) rows.push(rowFromSql(row))
      this.noteRead({ at: Date.now(), what, caller: '', rows: rows.length, bytes: 0, ms: Math.round(performance.now() - started), thread: 'main', ...(capped && rows.length >= LIST_WHERE_CAP ? { capped: true } : {}) }, asked)
    }
    const ordered = rows.length > SORT_ROWS_MAX && query.ordered === (where.newestFirst === true) ? rows : sortedRows(rows, where.newestFirst === true)
    return rowsOut<EntityMap[E]>(ordered)
  }

  /** How many rows a listWhere would match, counted inside SQLite: none of them reaches this thread. */
  async countWhere<E extends EntityName>(entity: E, where: ListWhere): Promise<number> {
    this.assertEntity(entity)
    await this.turn()
    const query = listWhereSql(entity, { ...where, limit: undefined, offset: undefined, all: true })
    if (query === null) return 0
    const sql = `SELECT count(*) AS cid, '' AS stamp, 0 AS deleted, '' AS payload FROM (${query.sql})`
    let count = 0
    const inWorker =
      this.canUseReader() &&
      (await this.readInWorker(sql, query.args, `countWhere ${entity} ${JSON.stringify(where)}`, null, (row) => {
        count = Number(row[0])
      }))
    return inWorker ? count : Number(this.db.prepare(sql).get(...query.args)?.['cid'] ?? 0)
  }

  /** Public reads always push LIMIT and OFFSET into SQLite, including normally cached small entities. */
  async listPage<E extends EntityName>(entity: E, where: ListWhere): Promise<Array<EntityMap[E]>> {
    this.assertEntity(entity)
    const query = listWhereSql(entity, { ...where, ...pageBounds(where) }, true)
    if (!query) return []
    await this.turn()
    return rowsOut<EntityMap[E]>(await this.readQuery(query.sql, query.args, 'IPC page ' + entity))
  }

  /** Never buffer an unlimited result or transfer an oversized row from SQLite into JS. */
  private async readQuery(sql: string, args: Array<string | number>, what: string, bounded = true): Promise<StoredRow[]> {
    const rows: StoredRow[] = []
    let bytes = 0
    const accept = (row: RawRow): void => {
      if (bounded) {
        bytes += Buffer.byteLength(row[3]) + Buffer.byteLength(row[0])
        if (!row[3] || bytes > PAGE_SCAN_BYTES || rows.length >= DEVICE_MAX_ROWS) throw new ReadTooLarge()
      }
      rows.push(storedFromRaw(row))
    }
    if (this.canUseReader() && await this.readInWorker(sql, args, what, null, accept)) return rows
    rows.length = 0
    bytes = 0
    const started = performance.now()
    for (const row of this.db.prepare(sql).iterate(...args)) {
      accept([stringField(row['cid']), stringField(row['stamp']), row['deleted'] === 1 ? 1 : 0, stringField(row['payload'])])
    }
    this.noteRead({ at: Date.now(), what, caller: '', rows: rows.length, bytes, ms: Math.round(performance.now() - started), thread: 'main' })
    return rows
  }

  /** How SQLite runs a listWhere (EXPLAIN QUERY PLAN lines), so a test can hold every shape to an index. */
  listWherePlan(entity: EntityName, where: ListWhere): string[] {
    this.assertEntity(entity)
    const query = listWhereSql(entity, where)
    if (query === null) return []
    return this.db
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.args)
      .map((row) => stringField(row['detail']))
  }

  async get<E extends EntityName>(entity: E, id: string): Promise<EntityMap[E] | null> {
    this.assertEntity(entity)
    await this.turn()
    const row = this.readRow(entity, id)
    if (row === null || row.deleted) return null
    return { id: row.cid, ...(entity === 'device' ? devicePayload(row.payload) : row.payload) } as EntityMap[E]
  }

  /** Ids of rows deleted on this device or by a sync (tombstones), so an importer can leave them deleted. */
  deletedIds(entity: EntityName): Set<string> {
    this.assertEntity(entity)
    const rows = this.db.prepare('SELECT cid FROM rows WHERE entity = ? AND deleted = 1').all(entity)
    return new Set(rows.map((row) => stringField(row['cid'])))
  }

  // ---- writing ----

  async upsert<E extends EntityName>(entity: E, input: RowInput<E>, options: { restore?: boolean } = {}): Promise<EntityMap[E]> {
    this.assertEntity(entity)
    await this.turn()
    const raw = input as Record<string, unknown>
    const suppliedId = raw.id
    const id = typeof suppliedId === 'string' && suppliedId !== '' ? suppliedId : randomUUID()
    const existing = this.readRow(entity, id)
    const timestamp = this.now()
    // A deleted row stays deleted: a write that carries an id it read earlier (a snapshot taken before the delete)
    // must not bring it back. Only an explicit restore does, and it starts from a clean row, not the deleted one.
    if (existing !== null && existing.deleted && options.restore !== true) throw new RowDeletedError(entity, id)

    const payload: Record<string, unknown> = { ...defaultsFor(entity) }
    if (existing !== null && !existing.deleted) Object.assign(payload, existing.payload)
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'id' || value === undefined) continue
      // No vault value is ever written into a synced row (vault/redact.ts): chat items, turns, memory, tasks.
      payload[key] = redactDeep(value)
    }
    if ((existing === null || existing.deleted) && typeof payload.createdAt !== 'number') {
      payload.createdAt = entity === 'chat_item' ? this.chatCreatedAt(timestamp) : timestamp
    }
    if (entity === 'device') Object.assign(payload, devicePayload(payload))
    if (UPDATED_AT_ENTITIES.has(entity)) payload.updatedAt = timestamp

    const writer = currentWriter()
    let seq = 0
    this.oneCommit(() => {
      if (entity === 'memory') this.keepVersion(id, existing === null || existing.deleted ? null : existing.payload, payload, writer)
      const stamp = encodeStamp(this.hlc.now())
      this.db
        .prepare(
          `INSERT INTO rows(entity, cid, stamp, deleted, payload, local, restored)
           VALUES(?, ?, ?, 0, ?, 1, ?)
           ON CONFLICT(entity, cid) DO UPDATE SET
             stamp = excluded.stamp,
             deleted = 0,
             payload = excluded.payload,
             local = 1,
             restored = excluded.restored`,
        )
        // Bringing back a deleted row marks it (and its later edits) so other replicas let it beat the tombstone.
        .run(entity, id, stamp, JSON.stringify(payload), existing?.deleted === true || existing?.restored === true ? 1 : 0)
      if (existing?.archived === true) this.dropBody(entity, id)
      seq = this.logChange(entity, id, '')
    })
    if (entity === 'chat_item') this.noteChatAt(payload.createdAt)

    const saved = { id, ...payload } as EntityMap[E]
    this.emit({ entity, row: saved, seq })
    return saved
  }

  /**
   * When a new chat row is written: now by the (corrected) clock, but never before the newest chat row already here,
   * from this device or another. A chat is read in createdAt order on every device, so a row stamped before the one
   * it answers would land up the chat, out of view (26 Nov 2026: the PC's clock was 35 minutes slow). A newest row
   * more than a day ahead is someone's broken clock, and is not followed.
   */
  private chatCreatedAt(now: number): number {
    const newest = this.newestChat()
    if (newest >= now && newest - now <= CHAT_FOLLOW_MAX_MS) return newest + 1
    return now
  }

  private newestChat(): number {
    if (this.newestChatAt === null) {
      const row = this.db.prepare(`SELECT MAX(${CREATED_SQL}) AS at FROM rows INDEXED BY rows_created WHERE entity = 'chat_item'`).get() as { at?: unknown } | undefined
      this.newestChatAt = numberField(row?.at)
    }
    return this.newestChatAt
  }

  private noteChatAt(at: unknown): void {
    const value = numberField(at)
    if (this.newestChatAt !== null && value > this.newestChatAt && value - this.now() <= CHAT_FOLLOW_MAX_MS) this.newestChatAt = value
  }

  /**
   * Read a row, let `step` decide, write what it returns: all in one synchronous step after the turn, so two callers
   * can never both read the same state (a conditional update: "decide this card only if nobody has yet").
   * The step returns the payload to write, or null to leave the row alone. null back: no such row.
   */
  async mutate<E extends EntityName, R>(
    entity: E,
    id: string,
    step: (payload: Record<string, unknown>) => { next: Record<string, unknown> | null; result: R },
  ): Promise<R | null> {
    this.assertEntity(entity)
    await this.turn()
    const existing = this.readRow(entity, id)
    if (existing === null || existing.deleted) return null
    const { next, result } = step({ ...existing.payload })
    if (next === null) return result
    const payload: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(next)) if (value !== undefined) payload[key] = redactDeep(value)
    if (UPDATED_AT_ENTITIES.has(entity)) payload.updatedAt = this.now()
    let seq = 0
    this.oneCommit(() => {
      const stamp = encodeStamp(this.hlc.now())
      this.db
        .prepare(
          `INSERT INTO rows(entity, cid, stamp, deleted, payload, local)
           VALUES(?, ?, ?, 0, ?, 1)
           ON CONFLICT(entity, cid) DO UPDATE SET
             stamp = excluded.stamp,
             deleted = 0,
             payload = excluded.payload,
             local = 1`,
        )
        .run(entity, id, stamp, JSON.stringify(payload))
      if (existing.archived === true) this.dropBody(entity, id)
      seq = this.logChange(entity, id, '')
    })
    this.emit({ entity, row: { id, ...payload } as EntityMap[E], seq })
    return result
  }

  async remove(entity: EntityName, id: string): Promise<void> {
    this.assertEntity(entity)
    await this.turn()
    const existing = this.readRow(entity, id)
    if (existing === null) return
    const writer = currentWriter()
    let seq = 0
    this.oneCommit(() => {
      if (entity === 'memory' && !existing.deleted) this.keepVersion(id, existing.payload, null, writer)
      const stamp = encodeStamp(this.hlc.now())
      this.db
        .prepare('UPDATE rows SET stamp = ?, deleted = 1, local = 1, restored = 0 WHERE entity = ? AND cid = ?')
        .run(stamp, entity, id)
      if (existing.archived === true) this.dropBody(entity, id)
      seq = this.logChange(entity, id, '')
    })
    this.emit({ entity, id, deleted: true, seq })
  }

  /** Wipe the synced rows and the watermarks. The device id is kept so HLC stamps stay stable. */
  async clearAll(): Promise<void> {
    this.dropList(null)
    this.db.exec('DELETE FROM rows')
    this.db.exec('DELETE FROM bodies')
    this.db.exec('DELETE FROM memory_versions')
    this.db.exec('DELETE FROM change_log')
    this.db.prepare("DELETE FROM kv WHERE k IN ('push_mark', 'cursor')").run()
    for (const entity of ENTITY_NAMES) this.emit({ entity, reset: true })
  }

  /**
   * Many writes as one: a single transaction, and one change event per entity at the end (an import of
   * thousands of rows must not make the window reload thousands of times).
   */
  async batch<T>(work: () => Promise<T>): Promise<T> {
    if (this.batching !== null) return work()
    const touched: StoreChange[] = []
    this.batching = touched
    this.db.exec('BEGIN')
    this.inTransaction = true
    let committed = false
    try {
      const result = await work()
      this.db.exec('COMMIT')
      committed = true
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.dropList(null)
      throw error
    } finally {
      this.inTransaction = false
      this.batching = null
      this.announce(touched, committed)
    }
  }

  /**
   * A few changes go out one by one; a flood becomes one reset per entity, so the window reads the list once.
   * Each event carries the change-log seq a device may resume from once it has applied it (resumePoints): the
   * events go out grouped by entity, not in log order, so an event's own seq could pass over a change of another
   * entity still to come, and a phone whose link dropped there would never ask for it again (8 Dec 2026). A batch
   * that rolled back carries none: its seqs were never kept and the next writes take them again.
   */
  private announce(changes: StoreChange[], committed = true): void {
    // Inside a batch (a sync page applied in one): the batch announces them all at its end, with their own seqs.
    if (this.batching !== null) {
      this.batching.push(...changes)
      return
    }
    const perEntity = new Map<EntityName, StoreChange[]>()
    for (const change of changes) {
      const list = perEntity.get(change.entity)
      if (list === undefined) perEntity.set(change.entity, [change])
      else list.push(change)
    }
    const out: Array<{ change: StoreChange; seqs: number[] }> = []
    for (const [entity, list] of perEntity) {
      const seqs = list.map((change) => change.seq ?? 0).filter((seq) => seq > 0)
      if (list.length > MAX_BATCH_CHANGES) out.push({ change: { entity, reset: true }, seqs })
      else if (list.length > MAX_SINGLE_CHANGES) out.push({ change: { entity, reset: true, batch: lastPerRow(list).map(withoutSeq) }, seqs })
      else for (const change of list) out.push({ change, seqs: change.seq === undefined ? [] : [change.seq] })
    }
    resumePoints(out, committed)
    for (const { change } of out) this.emit(change)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.checkpointer?.stop()
    this.checkpointer = null
    this.reader?.stop()
    this.reader = null
    if (this.archiveTimer !== null) clearTimeout(this.archiveTimer)
    this.archiveTimer = null
    this.db.close()
  }

  /** Where a full-disk write failure is reported (the disk watch), so this node can say it is out. */
  setDiskFullHandler(handler: ((error: unknown) => void) | null): void {
    this.diskFull = handler
  }

  /**
   * Checkpoints move to a worker thread (db-checkpoint.ts): the main connection stops checkpointing inside its own
   * writes. If the worker cannot run, the main connection checkpoints again as before.
   */
  startCheckpointer(options: { everyMs?: number; log?: (line: string, detail?: Record<string, unknown>) => void } = {}): boolean {
    if (this.closed || this.checkpointer !== null || this.file === ':memory:' || this.file === '') return false
    this.db.exec('PRAGMA wal_autocheckpoint = 0')
    let slowLogged = 0
    this.checkpointer = startCheckpointWorker(this.file, {
      everyMs: options.everyMs,
      onReport: (report) => {
        // A checkpoint that cannot write because the drive is full is the same news as a failed write.
        if (!report.ok && report.error !== undefined && isDiskFullError(report.error)) this.diskFull?.(new Error(report.error))
        if (report.ok && (report.ms ?? 0) > 1_000 && Date.now() - slowLogged > 60_000) {
          slowLogged = Date.now()
          options.log?.('Slow checkpoint (off the main thread)', { ms: report.ms, pages: report.log })
        }
      },
      onFail: (why) => {
        this.checkpointer = null
        if (this.closed) return
        try {
          this.db.exec('PRAGMA wal_autocheckpoint = 1000')
        } catch {
          // closed meanwhile
        }
        options.log?.('Checkpoint worker stopped; checkpoints run inline again', { why })
      },
    })
    return true
  }

  /** The connection's settings that matter for speed (tests and diagnostics). */
  pragmas(): { synchronous: number; autocheckpoint: number; cacheSize: number } {
    const one = (name: string): number => numberField(Object.values(this.db.prepare(`PRAGMA ${name}`).get() ?? {})[0])
    return { synchronous: one('synchronous'), autocheckpoint: one('wal_autocheckpoint'), cacheSize: one('cache_size') }
  }

  // ---- old step bodies ----

  /**
   * Old finished steps made light in place: a step's run record holds up to 50 KB of command output and input, and
   * 72,000 of them make the chat table 280 MB, so every read that walks steps pages all of it in. A step older than
   * `before` keeps its light row (what the window lists anyway, shared/light-row.ts) and its full body moves to the
   * `bodies` table, which no list touches; get() still finds it, so opening an old step shows its whole output and a
   * change merges onto all of it. The row's stamp and the change log are untouched: nothing is sent, and a device that
   * pulls the row later still gets it whole (changesAfter). Does a few rows per call, found off the main thread.
   */
  async archiveSlice(before: number, afterAt = 0, rows = ARCHIVE_SLICE_ROWS): Promise<{ changed: number; next: number; more: boolean }> {
    if (this.closed || this.inTransaction || this.batching !== null) return { changed: 0, next: afterAt, more: true }
    const picked = await this.readQuery(
      `SELECT cid, stamp, deleted, payload FROM rows INDEXED BY rows_kind_at WHERE entity = 'chat_item' AND ${KIND_SQL} = 'activity' AND ${CREATED_SQL} > ? AND ${CREATED_SQL} < ? AND deleted = 0 AND octet_length(payload) > ? ORDER BY ${CREATED_SQL} LIMIT ?`,
      [afterAt, before, ARCHIVE_MIN_BYTES, rows],
      'archive slice', false,
    )
    if (picked.length === 0) return { changed: 0, next: before, more: false }
    const last = picked[picked.length - 1]
    const next = last === undefined ? before : numberField(last.payload.createdAt)
    if (this.closed || this.inTransaction || this.batching !== null) return { changed: 0, next: afterAt, more: true }
    const keep = this.db.prepare('INSERT OR REPLACE INTO bodies(entity, cid, payload) VALUES(?, ?, ?)')
    const slim = this.db.prepare('UPDATE rows SET payload = ? WHERE entity = ? AND cid = ? AND stamp = ?')
    let changed = 0
    this.db.exec('BEGIN')
    this.inTransaction = true
    try {
      for (const row of picked) {
        const light = lightRow('chat_item', row.payload)
        // Nothing to cut (its bytes are in text a list needs), or a step still running: left as it is.
        if (light === row.payload || parseMetaText(row.payload['meta'])['status'] === 'running') continue
        const lightText = JSON.stringify(light)
        const full = JSON.stringify(row.payload)
        if (full.length - lightText.length < ARCHIVE_MIN_BYTES / 2) continue
        // Only if the row is still what was read (a change since then wins, and it stays whole).
        if (this.db.prepare('SELECT 1 AS x FROM rows WHERE entity = ? AND cid = ? AND stamp = ?').get('chat_item', row.cid, row.stamp) === undefined) continue
        keep.run('chat_item', row.cid, full)
        slim.run(lightText, 'chat_item', row.cid, row.stamp)
        changed += 1
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.inTransaction = false
    }
    return { changed, next, more: true }
  }

  /**
   * Moves old step bodies out, a little at a time, for as long as it takes: it starts after `delayMs`, leaves five
   * times as long as each slice took before the next, and holds off while the computer is short of memory or disk
   * (`busy`). Then once more every 6 hours for the steps that have grown old since.
   */
  startArchiver(options: { delayMs?: number; busy?: () => boolean; log?: (line: string, detail?: Record<string, unknown>) => void; ageMs?: number; minGapMs?: number } = {}): void {
    if (this.archiveTimer !== null || this.closed || this.file === ':memory:') return
    let after = 0
    let total = 0
    const schedule = (ms: number): void => {
      if (this.closed) return
      this.archiveTimer = setTimeout(() => void pass(), ms)
      this.archiveTimer.unref?.()
    }
    const pass = async (): Promise<void> => {
      if (this.closed) return
      if (options.busy?.() === true) return schedule(30_000)
      const started = performance.now()
      try {
        const out = await this.archiveSlice(Date.now() - (options.ageMs ?? ARCHIVE_AGE_MS), after)
        total += out.changed
        after = out.next
        if (!out.more) {
          if (total > 0) options.log?.('Old chat steps made light', { rows: total })
          after = 0
          total = 0
          return schedule(6 * 3_600_000)
        }
      } catch (error) {
        if (this.closed) return
        options.log?.('Making old chat steps light failed', { why: error instanceof Error ? error.message : String(error) })
        return schedule(600_000)
      }
      schedule(Math.max(options.minGapMs ?? 200, Math.round((performance.now() - started) * 5)))
    }
    schedule(options.delayMs ?? 90_000)
  }

  /** How many old steps have their body moved out (tests and diagnostics). */
  bodiesKept(): number {
    return numberField(this.db.prepare('SELECT count(*) AS n FROM bodies').get()?.['n'])
  }

  private dropBody(entity: EntityName, id: string): void {
    this.db.prepare('DELETE FROM bodies WHERE entity = ? AND cid = ?').run(entity, id)
  }

  // ---- memory versions ----

  /** Every kept version of one memory page, newest first. Kept on this device (each device keeps what it saw). */
  memoryHistory(memoryId: string): MemoryVersion[] {
    return this.db
      .prepare('SELECT memory_id, n, at, by, reason, changed, deleted, payload FROM memory_versions WHERE memory_id = ? ORDER BY n DESC')
      .all(memoryId)
      .map((row) => {
        let payload: Record<string, unknown> = {}
        let changed: string[] = []
        try {
          payload = JSON.parse(stringField(row['payload'])) as Record<string, unknown>
          changed = JSON.parse(stringField(row['changed'])) as string[]
        } catch {
          // A damaged entry still shows when and who.
        }
        return {
          memoryId: stringField(row['memory_id']),
          n: numberField(row['n']),
          at: numberField(row['at']),
          by: stringField(row['by']),
          reason: stringField(row['reason']),
          changed,
          deleted: numberField(row['deleted']) === 1,
          ...versionFields(payload),
        }
      })
  }

  /** The newest version number of a page (0 when it has none yet). */
  memoryVersionCount(memoryId: string): number {
    const row = this.db.prepare('SELECT MAX(n) AS n FROM memory_versions WHERE memory_id = ?').get(memoryId)
    return row === undefined ? 0 : numberField(row['n'])
  }

  /**
   * Keeps a version of a memory page as it is written: `after` null means deleted. A page written before
   * versions existed first gets its old text kept as version 1, so its first change is never lost. A write that
   * changes none of the kept fields (only a timestamp) keeps nothing.
   */
  private keepVersion(memoryId: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null, who: MemoryWriter): void {
    let n = this.memoryVersionCount(memoryId)
    const at = this.now()
    const insert = this.db.prepare(
      'INSERT OR REPLACE INTO memory_versions(memory_id, n, at, by, reason, changed, deleted, payload) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    )
    if (n === 0 && before !== null) {
      n = 1
      const when = numberField(before['updatedAt']) || numberField(before['createdAt']) || at
      insert.run(memoryId, n, when, 'earlier', '', JSON.stringify(['created']), 0, JSON.stringify(versionFields(before)))
    }
    let changed: string[]
    if (after === null) changed = ['deleted']
    else if (before === null) changed = ['created']
    else changed = changedFields(versionFields(before), versionFields(after))
    if (changed.length === 0) return
    n += 1
    const fields = versionFields(after ?? before ?? {})
    insert.run(memoryId, n, at, who.by.slice(0, 80), who.reason ?? '', JSON.stringify(changed), after === null ? 1 : 0, JSON.stringify(fields))
    if (n > MAX_VERSIONS) this.db.prepare('DELETE FROM memory_versions WHERE memory_id = ? AND n <= ?').run(memoryId, n - MAX_VERSIONS)
  }

  // ---- SyncStore ----

  async localChanges(afterStamp: string | null): Promise<Change[]> {
    const after = afterStamp === null ? null : decodeStamp(afterStamp)
    const changes: Change[] = []
    const statement = this.db.prepare(
      'SELECT r.cid AS cid, r.stamp AS stamp, r.deleted AS deleted, r.restored AS restored, COALESCE(b.payload, r.payload) AS payload FROM rows r LEFT JOIN bodies b ON b.entity = r.entity AND b.cid = r.cid WHERE r.entity = ? AND r.local = 1',
    )
    for (const entity of ENTITY_NAMES) {
      for (const row of statement.all(entity)) {
        const stored = rowFromSql(row)
        const stamp = decodeStamp(stored.stamp)
        if (stamp === null) continue
        if (after !== null && compareStamps(stamp, after) <= 0) continue
        changes.push({
          entity,
          id: stored.cid,
          deleted: stored.deleted,
          stamp: stored.stamp,
          payload: { ...stored.payload },
          ...(stored.restored === true && !stored.deleted ? { restore: true } : {}),
        })
      }
    }
    changes.sort((a, b) => compareStampStrings(a.stamp, b.stamp))
    return changes
  }

  /**
   * Apply changes from another device. `via` names the peer node that handed them over ('' for the sync service),
   * so the change log never hands a change back to the peer it came from.
   */
  /**
   * Apply a page from another device. Every change is either applied or named in `refused`: a change this device cannot
   * read (an unknown entity, a stamp that is not a stamp, an empty row) is never passed over in silence, because the
   * caller's cursor would move past it and that row would never come again (11 Dec 2026).
   */
  private pairingBrain: (id: string) => boolean = () => false

  /** Only certificate-pinned peers learned through pairing can bootstrap role rows before their own row arrives. */
  setPairingBrain(check: (id: string) => boolean): void {
    this.pairingBrain = check
  }

  /** The current stored grant. An absent row may bootstrap; an old malformed row or tombstone may not. */
  linkedRoles(id: string): DeviceRole[] | null | undefined {
    const row = this.readRow('device', id)
    if (row === null) return undefined
    if (row.deleted || row.payload['revoked'] === true) return null
    const roles = cleanRoles(row.payload['roles'])
    return roles.length === 0 ? null : roles
  }

  /**
   * What the device that handed a page over may write (devices/sync-policy.ts), from this node's own copy of its row.
   * The sync service ('') is the person's own account. A peer with no row yet is let in only when this node paired
   * with it as its brain; a store that is not a linked node has no device rows to go by.
   */
  private standing(via: string): Standing {
    if (via === '') return 'full'
    const row = this.readRow('device', via)
    if (row !== null) return standingOf(row)
    return this.localValue('devices_self_id') === null || this.pairingBrain(via) ? 'full' : 'none'
  }

  /** One change from a device that is not a brain: what it may write is kept, stamped here; the rest is refused. */
  private applyLimited(change: Change, via: string, standing: Standing): { refused: RefusedChange } | { touched: StoreChange } | null {
    const refuse = (reason: string): { refused: RefusedChange } => ({ refused: { entity: String(change.entity), id: String(change.id), reason, final: true } })
    if (standing === 'none') return refuse(SENDER_UNKNOWN)
    const remote = decodeStamp(change.stamp)
    if (remote === null || !isEntityName(change.entity)) return refuse('not a change this version knows')
    const existing = this.readRow(change.entity, change.id)
    const now = this.now()
    // A hands-only tool result can reach a second brain before its original command has replicated.
    // Retry an apparent reply for this caller, but do not grant any write until the addressed command exists.
    if (existing === null && change.entity === 'device_command' && !change.deleted && change.restore !== true &&
      change.payload['kind'] === 'tool' && change.payload['target'] === via &&
      ['sent', 'done', 'failed'].includes(String(change.payload['status']))) {
      return { refused: { entity: change.entity, id: change.id, reason: 'the addressed command has not arrived' } }
    }
    const ruled = limitedWrite(change, via, existing === null || existing.deleted ? null : existing.payload, now)
    if (ruled.kind === 'refuse') return refuse(ruled.reason)
    if (ruled.kind === 'same' || existing === null) return null
    if (ruled.ordered) {
      const local = decodeStamp(existing.stamp)
      if (local !== null && compareStamps(local, remote) >= 0) return null
    }
    // Its clock is folded in only when it is near ours: a device that is not a brain never moves this node's clock far.
    if (remote.device !== this.deviceId && remote.millis <= now + LIMITED_CLOCK_LEAD_MS) this.hlc.observe(remote)
    this.db
      .prepare('UPDATE rows SET stamp = ?, payload = ?, local = 1 WHERE entity = ? AND cid = ?')
      .run(encodeStamp(this.hlc.now()), JSON.stringify(ruled.payload), change.entity, change.id)
    // Logged as this node's own write, so the merged row goes on to the other brains and back to the device.
    const seq = this.logChange(change.entity, change.id, '')
    return { touched: { entity: change.entity, row: { id: change.id, ...ruled.payload } as EntityMap[EntityName], remote: true, seq } }
  }

  async applyRemote(changes: Change[], via = ''): Promise<AppliedRemote> {
    await this.turn()
    // One transaction for the whole page, not two commits per change: a pull of 200 changes was 400 commits on the
    // main thread (30 Oct 2026). Inside a batch() the batch's transaction already covers it.
    if (this.batching !== null || this.inTransaction || changes.length < 2) return this.applyRemoteRows(changes, via)
    this.db.exec('BEGIN')
    this.inTransaction = true
    try {
      const done = this.applyRemoteRows(changes, via, true)
      this.db.exec('COMMIT')
      this.inTransaction = false
      this.announce(done.touched)
      return { applied: done.applied, refused: done.refused }
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.inTransaction = false
      this.dropList(null)
      throw error
    }
  }

  private applyRemoteRows(changes: Change[], via: string): AppliedRemote
  private applyRemoteRows(changes: Change[], via: string, hold: true): { touched: StoreChange[]; applied: number; refused: RefusedChange[] }
  private applyRemoteRows(changes: Change[], via: string, hold = false): AppliedRemote | { touched: StoreChange[]; applied: number; refused: RefusedChange[] } {
    const touched: StoreChange[] = []
    const refused: RefusedChange[] = []
    let applied = 0
    /** Helper cards (chat_item ids) whose end is kept over an incoming stale "working" write. */
    const keep: string[] = []
    let standing = this.standing(via)
    for (const change of changes) {
      if (standing !== 'full') {
        const done = this.applyLimited(change, via, standing)
        if (done === null) continue
        if ('refused' in done) refused.push(done.refused)
        else {
          applied += 1
          touched.push(done.touched)
        }
        continue
      }
      if (change.entity === 'device' && this.localValue('devices_self_id')) {
        const sender = this.readRow('device', via)
        const senderRoles = sender?.payload['roles']
        const trusted = sender === null
          ? via !== '' && this.pairingBrain(via)
          : !sender.deleted && sender.payload['revoked'] !== true && Array.isArray(senderRoles) && senderRoles.includes('brain')
        const previousRoles = change.id === via ? senderRoles : undefined
        const nextRoles = change.payload['roles']
        const selfEdit = previousRoles !== undefined && (change.deleted || !Array.isArray(previousRoles)
          || !Array.isArray(nextRoles) || previousRoles.length !== nextRoles.length
          || previousRoles.some(role => !nextRoles.includes(role)))
        if (!trusted || selfEdit) {
          refused.push({ entity: change.entity, id: change.id, reason: 'Device roles must come from an existing brain.' })
          continue
        }
      }
      if (!isEntityName(change.entity) || typeof change.id !== 'string' || change.id === '') {
        refused.push({ entity: String(change.entity), id: String(change.id), reason: 'not a change this version knows' })
        continue
      }
      const remote = decodeStamp(change.stamp)
      if (remote === null) {
        refused.push({ entity: change.entity, id: change.id, reason: `stamp "${change.stamp.slice(0, 40)}" is not a stamp` })
        continue
      }
      // A row with no fields at all is not the row: an old husk written by a peer that could not read it. Applying it
      // would draw an empty message (or an "image unavailable" card) and hide the real row for good.
      if (!change.deleted && Object.keys(change.payload).length === 0) {
        refused.push({ entity: change.entity, id: change.id, reason: 'payload is empty' })
        continue
      }
      // Our own echo: do not fold it into the clock and do not clobber newer local work.
      if (remote.device === this.deviceId) continue

      this.hlc.observe(remote)
      const existing = this.readRow(change.entity, change.id)
      // A card (approval or question) is decided once, first decision wins on every device (runtime/card-claim.ts):
      // where the two copies differ on the decision, the winner's is kept whichever copy is newer, so a later
      // conflicting decision, or a write that has none, can never undo the first.
      if (existing !== null && !existing.deleted && !change.deleted) {
        const winners = cardWinners(change.entity, existing.payload, change.payload)
        if (winners !== null) {
          const local = decodeStamp(existing.stamp)
          const ours = local !== null && compareStamps(local, remote) >= 0
          const merged = withWinners(ours ? existing.payload : { ...change.payload }, winners)
          if (ours && JSON.stringify(merged) === JSON.stringify(existing.payload)) continue
          if (typeof merged.createdAt !== 'number') merged.createdAt = this.now()
          this.db
            .prepare('UPDATE rows SET stamp = ?, payload = ?, local = ? WHERE entity = ? AND cid = ?')
            .run(ours ? existing.stamp : change.stamp, JSON.stringify(merged), ours ? 1 : 0, change.entity, change.id)
          const seq = this.logChange(change.entity, change.id, ours ? '' : via)
          applied += 1
          touched.push({ entity: change.entity, row: { id: change.id, ...merged } as EntityMap[EntityName], remote: true, seq })
          continue
        }
      }
      if (existing !== null) {
        const local = decodeStamp(existing.stamp)
        // A tombstone beats a write that does not carry the explicit restore flag, whatever its stamp: a stale
        // device writing a row it had not yet heard was deleted must not bring it back. Our tombstone is announced
        // again so that device receives it.
        if (existing.deleted && !change.deleted && change.restore !== true) {
          this.logChange(change.entity, change.id, '')
          continue
        }
        // And the other way: an incoming tombstone takes a live row that was never restored, even one edited later.
        const tombstoneTakes = !existing.deleted && change.deleted && existing.restored !== true
        if (!tombstoneTakes && local !== null && compareStamps(local, remote) >= 0) continue
        // A helper's end beats a stale "working" write of the same run (another device wrote it from the card as it
        // was before the end reached it): ours is kept and stamped again, so it reaches that device and wins there too.
        if (!existing.deleted && !change.deleted && endedBeatsWorking(change.entity, existing.payload, change.payload)) {
          keep.push(change.id)
          continue
        }
      }
      const payload = change.entity === 'device' ? devicePayload(change.payload) : { ...change.payload }
      if (typeof payload.createdAt !== 'number') payload.createdAt = this.now()
      if (change.entity === 'memory') {
        const before = existing === null || existing.deleted ? null : existing.payload
        if (!(before === null && change.deleted)) this.keepVersion(change.id, before, change.deleted ? null : payload, { by: 'another device' })
      }

      this.db
        .prepare(
          `INSERT INTO rows(entity, cid, stamp, deleted, payload, local, restored)
           VALUES(?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(entity, cid) DO UPDATE SET
             stamp = excluded.stamp,
             deleted = excluded.deleted,
             payload = excluded.payload,
             local = 0,
             restored = excluded.restored`,
        )
        .run(change.entity, change.id, change.stamp, change.deleted ? 1 : 0, JSON.stringify(payload), change.restore === true && !change.deleted ? 1 : 0)
      if (existing?.archived === true) this.dropBody(change.entity, change.id)
      const seq = this.logChange(change.entity, change.id, via)
      applied += 1
      // A device row can change what this very sender may write: the rest of the page goes by the new one.
      if (change.entity === 'device') standing = this.standing(via)
      if (change.entity === 'chat_item' && !change.deleted) this.noteChatAt(payload.createdAt)
      // Marked as another device's write, so a watcher can tell a reply that arrived from one this device made.
      touched.push(change.deleted ? { entity: change.entity, id: change.id, deleted: true, remote: true, seq } : { entity: change.entity, row: { id: change.id, ...payload } as EntityMap[EntityName], remote: true, seq })
    }
    for (const id of new Set(keep)) {
      const kept = this.readRow('chat_item', id)
      if (kept === null) continue
      // Stamped after the clock saw the stale write, so it is newer than it everywhere.
      this.db.prepare('UPDATE rows SET stamp = ?, local = 1 WHERE entity = ? AND cid = ?').run(encodeStamp(this.hlc.now()), 'chat_item', id)
      this.logChange('chat_item', id, '')
    }
    if (hold) return { touched, applied, refused }
    this.announce(touched)
    return { applied, refused }
  }

  async pushMark(): Promise<string | null> {
    return this.kv('push_mark')
  }

  async setPushMark(stamp: string): Promise<void> {
    this.setKv('push_mark', stamp)
  }

  async cursor(): Promise<number> {
    const value = this.kv('cursor')
    if (value === null) return 0
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  }

  async setCursor(seq: number): Promise<void> {
    this.setKv('cursor', String(Math.max(0, Math.floor(seq))))
  }

  // ---- change log (replication between nodes, docs/devices-protocol.md s7) ----

  /** The newest change-log sequence number (0 when nothing has changed yet). */
  logSeq(): number {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM change_log').get()
    return row === undefined ? 0 : numberField(row['seq'])
  }

  /** How many change-log entries come after `seq` (a phone's catch-up decides whether paging is worth it). */
  logEntriesAfter(seq: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM change_log WHERE seq > ?').get(Math.max(0, Math.floor(seq)))
    return row === undefined ? 0 : numberField(row['n'])
  }

  /**
   * Rows changed after `seq`, oldest first, as they are now, each with its log seq. Entries that came from
   * `skipVia` are passed over (the peer already has them) but still move the cursor. Nothing while a batch is
   * open, so a change that may yet roll back never leaves this device.
   */
  changesAfter(seq: number, limit = 500, skipVia = '', entities?: readonly string[]): { changes: Change[]; cursor: number; unreadable: Unreadable[] } {
    const after = Math.max(0, Math.floor(seq))
    if (this.batching !== null) return { changes: [], cursor: after, unreadable: [] }
    // Only some entities (a peer backfilling kinds of rows it did not know before): read just those.
    const only = entities === undefined ? null : [...new Set(entities.filter(isEntityName))]
    if (only !== null && only.length === 0) return { changes: [], cursor: after, unreadable: [] }
    const entries = this.db
      .prepare(
        `SELECT l.seq AS seq, l.entity AS entity, l.cid AS cid, l.via AS via, r.stamp AS stamp, r.deleted AS deleted, r.restored AS restored, COALESCE(b.payload, r.payload) AS payload
         FROM change_log l LEFT JOIN rows r ON r.entity = l.entity AND r.cid = l.cid LEFT JOIN bodies b ON b.entity = l.entity AND b.cid = l.cid
         WHERE l.seq > ?${only === null ? '' : ` AND l.entity IN (${only.map(() => '?').join(', ')})`} ORDER BY l.seq LIMIT ?`,
      )
      .all(after, ...(only ?? []), Math.max(1, Math.floor(limit)))
    const changes: Change[] = []
    const unreadable: Unreadable[] = []
    let cursor = after
    for (const entry of entries) {
      const seq = numberField(entry['seq'])
      const entity = stringField(entry['entity'])
      const id = stringField(entry['cid'])
      // A log entry whose row is gone, whose stamp is not a stamp, or whose payload is not a row: it cannot be handed
      // over, and passing it would lose it on the peer for good. The cursor stops in front of the first one, so the
      // peer (and this node's own push) asks for it again; a copy that stayed unreadable is reported, never skipped in
      // silence (11 Dec 2026: a phone's voice row never reached his PC).
      const reason = !isEntityName(entity) ? 'unknown entity' : typeof entry['stamp'] !== 'string' ? 'row gone' : !isRecordPayload(entry['payload']) ? 'payload unreadable' : ''
      if (reason !== '') {
        unreadable.push({ entity, id, seq, reason })
        break
      }
      cursor = seq
      if (skipVia !== '' && stringField(entry['via']) === skipVia) continue
      changes.push({
        entity: entity as EntityName,
        id,
        deleted: numberField(entry['deleted']) === 1,
        stamp: stringField(entry['stamp']),
        payload: parsePayload(entry['payload']),
        seq,
        ...(numberField(entry['restored']) === 1 && numberField(entry['deleted']) !== 1 ? { restore: true } : {}),
      })
    }
    return { changes, cursor, unreadable }
  }

  /** A small value kept on this device only (replication cursors). */
  localValue(key: string): string | null {
    return this.kv(`local:${key}`)
  }

  setLocalValue(key: string, value: string): void {
    this.setKv(`local:${key}`, value)
  }

  /** Logs a row's change and answers its new seq (the row's one entry moves to the end of the log). */
  private logChange(entity: EntityName, cid: string, via: string): number {
    this.dropList(entity)
    return Number(this.db.prepare('INSERT OR REPLACE INTO change_log(entity, cid, via) VALUES(?, ?, ?)').run(entity, cid, via).lastInsertRowid)
  }

  // ---- events ----

  onChange(listener: StoreChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(change: StoreChange): void {
    if (this.batching !== null) {
      this.batching.push(change)
      return
    }
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch {
        // A listener is UI code; one failing must not break a write.
      }
    }
  }

  // ---- internals ----

  private readEntity(entity: EntityName): StoredRow[] {
    return this.db
      .prepare('SELECT cid, stamp, deleted, payload FROM rows WHERE entity = ?')
      .all(entity)
      .map(rowFromSql)
  }

  private readRow(entity: EntityName, id: string): StoredRow | null {
    const row = this.db
      .prepare('SELECT cid, stamp, deleted, payload, restored FROM rows WHERE entity = ? AND cid = ?')
      .get(entity, id)
    if (row === undefined) return null
    const stored = rowFromSql(row)
    // An old step made light (archiveSlice): its full body, so get() shows the whole output and a change merges onto
    // all of it. Only a row that says it was cut is looked up.
    if (entity !== 'chat_item' || typeof stored.payload['meta'] !== 'string' || !stored.payload['meta'].includes('"more":true')) return stored
    const body = this.db.prepare('SELECT payload FROM bodies WHERE entity = ? AND cid = ?').get(entity, id)
    if (body === undefined) return stored
    return { ...stored, payload: parsePayload(body['payload']), archived: true }
  }

  private kv(key: string): string | null {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key)
    const value = row === undefined ? undefined : row['v']
    return typeof value === 'string' ? value : null
  }

  private setKv(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, value)
  }

  private assertEntity(entity: string): asserts entity is EntityName {
    if (!isEntityName(entity)) throw new Error(`Unknown entity: ${entity}`)
  }
}

/** What String.trim() takes off, for SQLite's trim(). */
const BLANK_SQL = `char(${[9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279].join(',')})`

/** The SQL of a listWhere, or null when nothing can match (an empty kinds list, a kind outside it). */
function listWhereSql(entity: EntityName, where: ListWhere, page = false): { sql: string; args: Array<string | number>; ordered: boolean } | null {
  const clauses = ['entity = ?', 'deleted = 0']
  const args: Array<string | number> = [entity]
  if (where.thread !== undefined) {
    clauses.push("json_extract(payload, '$.thread') = ?")
    args.push(where.thread)
  }
  if (where.kinds !== undefined && where.kinds.length === 0) return null
  if (where.kind !== undefined && where.kinds !== undefined && !where.kinds.includes(where.kind)) return null
  const wanted = [...new Set(where.kind !== undefined ? [where.kind] : (where.kinds ?? []))]
  if (wanted.length === 1) {
    clauses.push(`${KIND_SQL} = ?`)
    args.push(wanted[0]!)
  } else if (wanted.length > 1) {
    clauses.push(`${KIND_SQL} IN (${wanted.map(() => '?').join(', ')})`)
    args.push(...wanted)
  }
  const except = where.exceptKinds ?? []
  if (except.length > 0) {
    clauses.push(`${KIND_SQL} NOT IN (${except.map(() => '?').join(', ')})`)
    args.push(...except)
  }
  if (where.withoutHelperSteps === true) {
    // memory/chats.ts isHelperStep, inside SQLite: a helper card, or a step whose meta.helper is a non-empty string.
    // The kind is tested first, so only activity rows have their meta looked into (27 Nov 2026 freeze: parsing the
    // meta of 340,000 helper steps on the main thread for every chat_read held the PC for 52 s).
    clauses.push(`${KIND_SQL} != 'helper'`)
    clauses.push(
      `(${KIND_SQL} != 'activity' OR CASE WHEN json_valid(json_extract(payload, '$.meta')) AND json_type(json_extract(payload, '$.meta'), '$.helper') = 'text' THEN json_extract(json_extract(payload, '$.meta'), '$.helper') = '' ELSE 1 END)`,
    )
  }
  if (where.withText === true) clauses.push(`trim(coalesce(json_extract(payload, '$.text'), ''), ${BLANK_SQL}) != ''`)
  if (where.statuses !== undefined) {
    if (where.statuses.length === 0) return null
    const statuses = [...new Set(where.statuses)]
    clauses.push(`${STATUS_SQL} IN (${statuses.map(() => '?').join(', ')})`)
    args.push(...statuses)
  }
  if (where.contains !== undefined && where.contains !== '') {
    clauses.push('instr(payload, ?) > 0')
    args.push(where.contains)
  }
  if (where.chat !== undefined) {
    clauses.push(`${CHAT_KEY} = ?`)
    args.push(where.chat === '' ? 'main' : where.chat)
  }
  if (where.since !== undefined && where.since > 0) {
    clauses.push(`${CREATED_SQL} > ?`)
    args.push(where.since)
  }
  if (where.before !== undefined && where.before > 0) {
    clauses.push(`${CREATED_SQL} < ?`)
    args.push(where.before)
  }
  // The index is named, never left to the planner: with no statistics SQLite picked rows_created (to skip a sort)
  // and read every row of the entity, 0.4 to 1.8 s on the main thread per query on 60,000 chat rows (28 Oct 2026).
  const index =
    where.thread !== undefined
      ? 'rows_thread_at'
      : where.chat !== undefined
        ? 'rows_chat_kind_at'
        : wanted.length > 0 || except.length > 0 || where.withoutHelperSteps === true
          ? 'rows_kind_at'
          : where.statuses !== undefined
            ? 'rows_status_at'
            : 'rows_created'
  // A chat-row read with no limit gets the newest LIST_WHERE_CAP (the caller's order is restored after), unless it
  // says it needs them all: those bytes are what took 54 s.
  const capped = entity === 'chat_item' && where.limit === undefined && where.all !== true
  const newestFirst = where.newestFirst === true || capped
  const order = newestFirst ? 'DESC' : 'ASC'
  let sql = `SELECT ${page ? PAGE_FIELDS : 'cid, stamp, deleted, payload'} FROM rows INDEXED BY ${index} WHERE ${clauses.join(' AND ')} ORDER BY ${CREATED_SQL} ${order}, stamp ${order}`
  if (where.limit !== undefined && where.limit > 0) {
    sql += ' LIMIT ?'
    args.push(Math.floor(where.limit))
  } else if (capped) {
    sql += ' LIMIT ?'
    args.push(LIST_WHERE_CAP)
  }
  if (where.offset !== undefined && where.offset > 0) {
    if (!sql.includes(' LIMIT ?')) sql += ' LIMIT -1'
    sql += ' OFFSET ?'
    args.push(Math.floor(where.offset))
  }
  return { sql, args, ordered: newestFirst }
}

/** A row from a read worker. */
function storedFromRaw(row: RawRow): StoredRow {
  return { cid: row[0], stamp: row[1], deleted: row[2] === 1, payload: parsePayload(row[3]) }
}

/** Rows parsed in slices, with a turn for the event loop between them. */
async function parseSliced(raw: Array<Record<string, SQLOutputValue>>): Promise<StoredRow[]> {
  const out: StoredRow[] = []
  let sliceStart = performance.now()
  for (let i = 0; i < raw.length; i++) {
    out.push(rowFromSql(raw[i] as Record<string, SQLOutputValue>))
    if (i % 32 === 31 && performance.now() - sliceStart >= READ_SLICE_MS) {
      await yieldNow()
      sliceStart = performance.now()
    }
  }
  return out
}

/** Rows as callers get them, in slices when there are many. */
function rowsOut<T>(rows: StoredRow[]): Promise<T[]> | T[] {
  if (rows.length <= 2_000) return rows.map((row) => ({ id: row.cid, ...row.payload }) as T)
  return (async () => {
    const out: T[] = []
    let sliceStart = performance.now()
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] as StoredRow
      out.push({ id: row.cid, ...row.payload } as T)
      if (i % 256 === 255 && performance.now() - sliceStart >= READ_SLICE_MS) {
        await yieldNow()
        sliceStart = performance.now()
      }
    }
    return out
  })()
}

/** The nearest frames of a captured stack, for the log. */
function callerOf(stack: string | undefined): string {
  if (stack === undefined) return ''
  const lines = stack.split('\n').slice(1, 6).map((line) => line.trim().replace(/^at /, ''))
  return lines
    .slice(0, 3)
    .map((line) => line.replace(/\(.*[\\/]/, '(').replace(/^async /, ''))
    .join(' < ')
}

function parseMetaText(meta: unknown): Record<string, unknown> {
  if (typeof meta !== 'string') return {}
  try {
    const value: unknown = JSON.parse(meta)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** One change per row (the last one), in the order they happened. */
/** A change inside a reset's batch carries no seq of its own: only the whole event says where a device may resume. */
function withoutSeq(change: StoreChange): StoreChange {
  if (change.seq === undefined) return change
  const { seq: _seq, ...rest } = change
  return rest
}

/**
 * Sets each event's `seq` to the change-log seq a device may resume from once it has applied the events up to it:
 * the highest seq such that every change of the announcement at or below it has been in this event or an earlier
 * one. Events are sent in this order, so a device that keeps the newest seq it applied never skips a change, however
 * the events were grouped. An event that leaves a lower change still to come carries the point below that change
 * (or none at all). Pure, for tests.
 */
export function resumePoints(events: Array<{ change: StoreChange; seqs: number[] }>, committed = true): void {
  const all = [...new Set(events.flatMap((event) => event.seqs))].sort((a, b) => a - b)
  const sent = new Set<number>()
  let next = 0
  for (const event of events) {
    for (const seq of event.seqs) sent.add(seq)
    while (next < all.length && sent.has(all[next] as number)) next += 1
    const point = next > 0 ? (all[next - 1] as number) : 0
    if (committed && point > 0) event.change.seq = point
    else delete event.change.seq
  }
}

function lastPerRow(changes: StoreChange[]): StoreChange[] {
  const last = new Map<string, StoreChange>()
  changes.forEach((change, at) => {
    const id = change.id ?? (change.row as { id?: string } | undefined)?.id ?? `#${at}`
    last.delete(id)
    last.set(id, change)
  })
  return [...last.values()]
}

function yieldNow(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A chat row's chat ('main' when untagged), read from its payload. */
/** Old or malformed role fields carry no grant and must not break device lists. */
function devicePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const supplied = Array.isArray(payload['roles']) ? payload['roles'] : []
  const roles = cleanRoles(supplied).sort((a, b) => supplied.indexOf(a) - supplied.indexOf(b))
  const urls = Array.isArray(payload['urls']) ? payload['urls'].filter((url): url is string => typeof url === 'string') : []
  return { ...payload, roles, urls }
}

function chatOfPayload(payload: Record<string, unknown>): string {
  const meta = payload['meta']
  if (typeof meta !== 'string' || !meta.includes('"chat"')) return 'main'
  try {
    const chat = (JSON.parse(meta) as { chat?: unknown }).chat
    return typeof chat === 'string' && chat !== '' ? chat : 'main'
  } catch {
    return 'main'
  }
}

function rowFromSql(row: Record<string, SQLOutputValue>): StoredRow {
  return {
    cid: stringField(row['cid']),
    stamp: stringField(row['stamp']),
    deleted: numberField(row['deleted']) === 1,
    payload: parsePayload(row['payload']),
    ...(numberField(row['restored']) === 1 ? { restored: true } : {}),
  }
}

function stringField(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** A log entry that cannot be handed over as a change: its row is gone, its stamp is not a stamp, or its payload is not a row. */
export interface Unreadable {
  entity: string
  id: string
  seq: number
  reason: string
}

/** What came of applying a page from another device: how many landed, and the ones that could not be read. */
export interface AppliedRemote {
  applied: number
  refused: RefusedChange[]
}

/** One change this device could not apply, with the reason, so it can be asked for again and never vanish in silence. */
export interface RefusedChange {
  entity: string
  id: string
  reason: string
  /** The sender's role does not let it write this row: asking again changes nothing (devices/sync-policy.ts). */
  final?: true
}

/** Whether a stored payload is a row at all (a JSON object); a NULL, a string or an array is not one. */
function isRecordPayload(value: SQLOutputValue | undefined): boolean {
  if (typeof value !== 'string') return false
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function parsePayload(value: SQLOutputValue | undefined): Record<string, unknown> {
  if (typeof value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Rows in store order (createdAt, then stamp), each stamp decoded once rather than on every comparison. */
function sortedRows(rows: StoredRow[], newestFirst: boolean): StoredRow[] {
  const keyed = rows.map((row) => ({ row, at: numberField(row.payload.createdAt), stamp: decodeStamp(row.stamp) }))
  keyed.sort((a, b) => {
    const byTime =
      a.at === b.at
        ? a.stamp === null || b.stamp === null
          ? a.row.stamp < b.row.stamp
            ? -1
            : a.row.stamp > b.row.stamp
              ? 1
              : 0
          : compareStamps(a.stamp, b.stamp)
        : a.at < b.at
          ? -1
          : 1
    return newestFirst ? -byTime : byTime
  })
  return keyed.map((entry) => entry.row)
}

function compareStampStrings(a: string, b: string): number {
  const left = decodeStamp(a)
  const right = decodeStamp(b)
  if (left === null || right === null) return a < b ? -1 : a > b ? 1 : 0
  return compareStamps(left, right)
}

const HELPER_ENDED: ReadonlySet<unknown> = new Set(['done', 'failed', 'stopped'])

function helperMeta(payload: Record<string, unknown>): Record<string, unknown> | null {
  if (payload['kind'] !== 'helper' || typeof payload['meta'] !== 'string') return null
  try {
    const meta = JSON.parse(payload['meta']) as unknown
    return typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Is `ours` a helper card that ended, and `incoming` the same run's card still saying working? Then the end wins
 * whatever the stamps say. A new run (a push, a resume) carries a new runToken, so it is never held back by this.
 * Exported for tests.
 */
export function endedBeatsWorking(entity: string, ours: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  if (entity !== 'chat_item') return false
  const mine = helperMeta(ours)
  const theirs = helperMeta(incoming)
  if (mine === null || theirs === null) return false
  if (!HELPER_ENDED.has(mine['state']) || theirs['state'] !== 'working') return false
  const token = typeof mine['runToken'] === 'string' ? mine['runToken'] : ''
  return token !== '' && theirs['runToken'] === token
}

/** Sensible starting values so a partial input still produces a complete row. */
function defaultsFor(entity: EntityName): Record<string, unknown> {
  switch (entity) {
    case 'chat_item':
      return { kind: 'user', text: '', meta: '{}' }
    case 'turn':
      return { thread: 'main', json: '{}' }
    case 'memory':
      return {
        title: '',
        body: '',
        kind: 'fact',
        topics: '',
        pinned: false,
        source: 'user',
        updatedAt: 0,
      }
    case 'goal':
      return { title: '', why: '', status: 'open' }
    case 'task':
      return {
        goalId: null,
        title: '',
        notes: '',
        status: 'todo',
        dueAt: null,
        owner: 'user',
        blocker: '',
        updatedAt: 0,
      }
    case 'trigger':
      return {
        name: '',
        kind: 'daily',
        spec: '',
        prompt: '',
        enabled: true,
        lastRunAt: null,
        lastResult: '',
      }
    case 'project':
      return { name: '', description: '', icon: { glyph: 'folder', color: 'iris' }, path: '', profile: '', hidden: false, chats: [] }
    case 'device':
      return { name: '', kind: 'desktop', platform: 'linux', roles: [], priority: 0, urls: [], fp: '', facts: {}, pairedAt: 0, lastSeen: 0, revoked: false }
    case 'device_command':
      return { target: '', kind: 'notify', status: 'queued', note: '', chat: 'main', brainId: '', expiresAt: 0, updatedAt: 0 }
    case 'turn_lease':
      return { kind: 'turn', chatId: 'main', messageId: '', brainId: '', status: 'running', attempt: 1, heartbeatAt: 0, startedAt: 0, prompt: '' }
    case 'job':
      return { kind: 'msg', device: '', from: '', helper: '', op: '', text: '', item: '', status: 'sent', info: '', at: 0 }
    case 'prompt_rule':
      return { text: '', reason: '', status: 'active', updatedAt: 0, history: [] }
    case 'wakeup':
      return {
        kind: 'wake', wake: '', severity: 'urgent', title: '', whatToDo: '', source: { kind: 'agent', ref: '', link: '' }, devices: 'auto', targets: [],
        dedupeKey: '', rateKey: '', at: 0, firedBy: '', firedOn: '', withdrawn: false, cancelled: false, repeats: 0, updatedAt: 0,
        by: '', byName: '', n: 0, until: 0, device: '',
      }
    case 'miniapp':
      return {
        name: '', description: '', icon: 'apps', profile: '', files: {}, permissions: [], subscribe: [], refreshMinutes: 0, version: 1, history: [],
        pinned: 0, allowed: [], data: {}, check: { version: 0, at: 0, ok: false, issues: [], shots: [] }, by: '', openedAt: 0, updatedAt: 0,
      }
    case 'pref':
      return { value: '', updatedAt: 0 }
  }
}
