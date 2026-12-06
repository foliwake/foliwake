// The move tables of a site's state database: `storage_moves` (one row per move) and `storage_move_objects`
// (one row per object of the source). The connection is the state database's own (`openDatabase(path).raw`,
// src/publish/db.ts); this module opens none. The calls are async so that another state store can take
// their place.
//
// Keys are ordered by SQLite's BINARY collation, which compares the UTF-8 bytes: the order of bucket listings
// on both backends (`compareKeys` of src/store/bucket-admin.ts), so a cursor of the ledger and one of a
// listing agree. No ordering here goes through JavaScript string comparison (UTF-16).
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { inTransaction } from '../../shared/sqlite-transaction.js';
import type {
  LedgerObject,
  ListedObject,
  ListingDelta,
  MoveCounts,
  MoveLedger,
  MoveRecord,
  MoveState,
  MoveStep,
  NewMove,
  ObjectState,
  StoragePlace,
} from './records.js';

export const MOVE_TABLES_SCHEMA = `
CREATE TABLE IF NOT EXISTS storage_moves (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('copying', 'verifying', 'switching', 'finishing', 'stopped', 'failed',
    'done', 'cancelling', 'cancelled')),
  step TEXT NOT NULL CHECK (step IN ('copy', 'verify', 'switch', 'caches')),
  from_storage TEXT NOT NULL,
  to_storage TEXT NOT NULL,
  from_target TEXT NOT NULL,
  to_target TEXT NOT NULL,
  onto_previous INTEGER NOT NULL DEFAULT 0,
  objects_total INTEGER,
  bytes_total INTEGER,
  objects_copied INTEGER NOT NULL DEFAULT 0,
  bytes_copied INTEGER NOT NULL DEFAULT 0,
  objects_verified INTEGER NOT NULL DEFAULT 0,
  passes INTEGER NOT NULL DEFAULT 0,
  target_listed_at TEXT,
  requested_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS storage_moves_active ON storage_moves (site)
  WHERE state IN ('copying', 'verifying', 'switching', 'finishing', 'stopped', 'failed', 'cancelling');
CREATE TABLE IF NOT EXISTS storage_move_objects (
  move_id TEXT NOT NULL,
  key TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  state TEXT NOT NULL CHECK (state IN ('listed', 'copied', 'verified')),
  wrote INTEGER NOT NULL DEFAULT 0,
  preexisting INTEGER NOT NULL DEFAULT 0,
  mutable INTEGER NOT NULL DEFAULT 0,
  pass INTEGER NOT NULL,
  PRIMARY KEY (move_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS storage_move_objects_state ON storage_move_objects (move_id, state, key);
`;

type Row = Record<string, SQLInputValue>;

const now = (): string => new Date().toISOString();
const num = (value: SQLInputValue | undefined): number => Number(value ?? 0);
const numOrNull = (value: SQLInputValue | undefined): number | null => (value === null ? null : num(value));
const textOrNull = (value: SQLInputValue | undefined): string | null => (value === null ? null : String(value));

/** The move tables on a state database connection, created when missing. */
export function sqliteMoveLedger(db: DatabaseSync): MoveLedger {
  db.exec(MOVE_TABLES_SCHEMA);
  return {
    createMove: async (move) => createMove(db, move),
    getMove: async (id) => readMove(db, id),
    setMoveState: async (id, state, step) => setMoveState(db, id, state, step),
    recordListing: (id, pages) => recordListing(db, id, pages),
    markPreexisting: (id, pages) => markPreexisting(db, id, pages),
    objectsIn: async (id, state, afterKey, limit) => objectsIn(db, id, state, afterKey, limit),
    markCopied: async (id, key, facts) => markCopied(db, id, key, facts),
    markVerified: async (id, key) => void run(db, VERIFIED_SQL, id, key),
    forget: async (id, key) => void run(db, 'DELETE FROM storage_move_objects WHERE move_id = ? AND key = ?', id, key),
    sizeFacts: async (id, limit) => sizeFacts(db, id, limit),
    refreshCounts: async (id) => refreshCounts(db, id),
    vanishedKeys: async (id, limit) => vanishedKeys(db, id, limit),
  };
}

function run(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

// ---------------------------------------------------------------- moves

const INSERT_MOVE_SQL = `INSERT INTO storage_moves (id, site, state, step, from_storage, to_storage,
  from_target, to_target, onto_previous, requested_by, started_at, updated_at)
  VALUES (?, ?, 'copying', 'copy', ?, ?, ?, ?, ?, ?, ?, ?)`;

function createMove(db: DatabaseSync, move: NewMove): MoveRecord {
  const at = now();
  const places = [JSON.stringify(move.from), JSON.stringify(move.to)];
  const targets = [move.fromTarget, move.toTarget];
  run(
    db,
    INSERT_MOVE_SQL,
    move.id,
    move.site,
    ...places,
    ...targets,
    Number(move.ontoPrevious),
    move.requestedBy,
    at,
    at,
  );
  return readMove(db, move.id) as MoveRecord;
}

function readMove(db: DatabaseSync, id: string): MoveRecord | null {
  const row = db.prepare('SELECT * FROM storage_moves WHERE id = ?').get(id) as Row | undefined;
  return row ? moveOf(row) : null;
}

function moveOf(row: Row): MoveRecord {
  return {
    id: String(row.id),
    site: String(row.site),
    state: String(row.state) as MoveState,
    step: String(row.step) as MoveStep,
    from: JSON.parse(String(row.from_storage)) as StoragePlace,
    to: JSON.parse(String(row.to_storage)) as StoragePlace,
    fromTarget: String(row.from_target),
    toTarget: String(row.to_target),
    ontoPrevious: num(row.onto_previous) === 1,
    objectsTotal: numOrNull(row.objects_total),
    bytesTotal: numOrNull(row.bytes_total),
    objectsCopied: num(row.objects_copied),
    bytesCopied: num(row.bytes_copied),
    objectsVerified: num(row.objects_verified),
    passes: num(row.passes),
    targetListedAt: textOrNull(row.target_listed_at),
    requestedBy: String(row.requested_by),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
  };
}

function setMoveState(db: DatabaseSync, id: string, state: MoveState, step: MoveStep): void {
  run(db, 'UPDATE storage_moves SET state = ?, step = ?, updated_at = ? WHERE id = ?', state, step, now(), id);
}

const COUNTS_SQL = `SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes,
  COALESCE(SUM(state != 'listed'), 0) AS copied,
  COALESCE(SUM(CASE WHEN state != 'listed' THEN size END), 0) AS copied_bytes,
  COALESCE(SUM(state = 'verified'), 0) AS verified
  FROM storage_move_objects WHERE move_id = ?`;

const UPDATE_COUNTS_SQL = `UPDATE storage_moves SET objects_total = ?, bytes_total = ?, objects_copied = ?,
  bytes_copied = ?, objects_verified = ?, updated_at = ? WHERE id = ?`;

function refreshCounts(db: DatabaseSync, id: string): MoveCounts {
  const row = db.prepare(COUNTS_SQL).get(id) as Row;
  const counts: MoveCounts = {
    objectsTotal: num(row.objects),
    bytesTotal: num(row.bytes),
    objectsCopied: num(row.copied),
    bytesCopied: num(row.copied_bytes),
    objectsVerified: num(row.verified),
  };
  const values = [counts.objectsTotal, counts.bytesTotal, counts.objectsCopied, counts.bytesCopied];
  run(db, UPDATE_COUNTS_SQL, ...values, counts.objectsVerified, now(), id);
  return counts;
}

// ---------------------------------------------------------------- listings

interface PassCounter {
  pass: number;
  added: number;
  changed: number;
}

async function recordListing(
  db: DatabaseSync,
  id: string,
  pages: AsyncIterable<ListedObject[]>,
): Promise<ListingDelta> {
  const pass = (readMove(db, id)?.passes ?? 0) + 1;
  const counter: PassCounter = { pass, added: 0, changed: 0 };
  for await (const page of pages) inTransaction(db, () => page.forEach((item) => upsertListed(db, id, item, counter)));
  run(db, 'UPDATE storage_moves SET passes = ?, updated_at = ? WHERE id = ?', pass, now(), id);
  const vanished = db.prepare(VANISHED_COUNT_SQL).get(id, pass) as Row;
  const { objectsTotal, bytesTotal } = refreshCounts(db, id);
  const { added, changed } = counter;
  return { pass, added, changed, vanished: num(vanished.n), objects: objectsTotal, bytes: bytesTotal };
}

const VANISHED_COUNT_SQL = 'SELECT COUNT(*) AS n FROM storage_move_objects WHERE move_id = ? AND pass < ?';

const INSERT_OBJECT_SQL = `INSERT INTO storage_move_objects (move_id, key, size, sha256, state, mutable, pass)
  VALUES (?, ?, ?, ?, 'listed', ?, ?)`;
const RELIST_OBJECT_SQL = `UPDATE storage_move_objects SET size = ?, sha256 = ?, state = 'listed', pass = ?
  WHERE move_id = ? AND key = ?`;
const SEEN_OBJECT_SQL = 'UPDATE storage_move_objects SET pass = ? WHERE move_id = ? AND key = ?';

function upsertListed(db: DatabaseSync, id: string, item: ListedObject, counter: PassCounter): void {
  const known = db.prepare('SELECT * FROM storage_move_objects WHERE move_id = ? AND key = ?').get(id, item.key);
  const sha = item.sha256 ?? null;
  if (!known) {
    run(db, INSERT_OBJECT_SQL, id, item.key, item.size, sha, Number(isMutableKey(item.key)), counter.pass);
    counter.added += 1;
  } else if (hasChanged(objectOf(known as Row), item)) {
    run(db, RELIST_OBJECT_SQL, item.size, sha, counter.pass, id, item.key);
    counter.changed += 1;
  } else {
    run(db, SEEN_OBJECT_SQL, counter.pass, id, item.key);
  }
}

/** A mutable key may change in place without changing its size: it is checked again on every pass. */
function hasChanged(known: LedgerObject, listed: ListedObject): boolean {
  if (known.mutable) return known.state !== 'listed';
  if (known.size !== listed.size) return true;
  return Boolean(listed.sha256 && known.sha256 && listed.sha256 !== known.sha256);
}

async function markPreexisting(db: DatabaseSync, id: string, pages: AsyncIterable<{ key: string }[]>): Promise<number> {
  if (readMove(db, id)?.targetListedAt) return 0;
  let marked = 0;
  const sql = 'UPDATE storage_move_objects SET preexisting = 1 WHERE move_id = ? AND key = ?';
  for await (const page of pages) {
    marked += inTransaction(db, () => page.reduce((sum, item) => sum + run(db, sql, id, item.key), 0));
  }
  run(db, 'UPDATE storage_moves SET target_listed_at = ?, updated_at = ? WHERE id = ?', now(), now(), id);
  return marked;
}

// ---------------------------------------------------------------- objects

function objectOf(row: Row): LedgerObject {
  return {
    key: String(row.key),
    size: num(row.size),
    sha256: textOrNull(row.sha256),
    state: String(row.state) as ObjectState,
    wrote: num(row.wrote) === 1,
    preexisting: num(row.preexisting) === 1,
    mutable: num(row.mutable) === 1,
    pass: num(row.pass),
  };
}

const OBJECTS_IN_SQL = `SELECT * FROM storage_move_objects WHERE move_id = ? AND state = ? AND key > ?
  ORDER BY key LIMIT ?`;

function objectsIn(db: DatabaseSync, id: string, state: ObjectState, after: string, limit: number): LedgerObject[] {
  return (db.prepare(OBJECTS_IN_SQL).all(id, state, after, limit) as Row[]).map(objectOf);
}

const COPIED_SQL = `UPDATE storage_move_objects SET state = 'copied', size = ?, sha256 = ?, wrote = MAX(wrote, ?)
  WHERE move_id = ? AND key = ?`;
const VERIFIED_SQL = `UPDATE storage_move_objects SET state = 'verified' WHERE move_id = ? AND key = ?`;

function markCopied(
  db: DatabaseSync,
  id: string,
  key: string,
  facts: { size: number; sha256: string; wrote: boolean },
): void {
  run(db, COPIED_SQL, facts.size, facts.sha256, Number(facts.wrote), id, key);
}

const SIZE_FACTS_SQL = `SELECT COALESCE(MAX(size), 0) AS largest, COALESCE(SUM(size > ?), 0) AS over
  FROM storage_move_objects WHERE move_id = ?`;

function sizeFacts(db: DatabaseSync, id: string, limit: number): { largest: number; overLimit: number } {
  const row = db.prepare(SIZE_FACTS_SQL).get(limit, id) as Row;
  return { largest: num(row.largest), overLimit: num(row.over) };
}

function vanishedKeys(db: DatabaseSync, id: string, limit: number): string[] {
  const pass = readMove(db, id)?.passes ?? 0;
  const sql = 'SELECT key FROM storage_move_objects WHERE move_id = ? AND pass < ? ORDER BY key LIMIT ?';
  return (db.prepare(sql).all(id, pass, limit) as Row[]).map((row) => String(row.key));
}
