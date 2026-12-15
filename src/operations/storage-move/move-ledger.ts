// The move tables of a site's state database: `storage_moves` (one row per move), `storage_move_objects`
// (one row per object of the source), `storage_move_target_keys` (what the target held before the move) and
// `storage_move_saved_refs` (the refs a move back found in the old copy, put back if it is cancelled) with
// `storage_move_ref_writes` (what a move back wrote over them, or that it deleted one).
// The listing passes are in ./move-ledger-passes.ts. The connection is the state database's own
// (`openDatabase(path).raw`, src/publish/db.ts); this module opens none. The calls are async so that another
// state store can take their place.
//
// Keys are ordered by SQLite's BINARY collation, which compares the UTF-8 bytes: the order of bucket listings
// on both backends (`compareKeys` of src/store/bucket-admin.ts), so a cursor of the ledger and one of a
// listing agree. No ordering here goes through JavaScript string comparison (UTF-16).
import type { DatabaseSync } from 'node:sqlite';

import { type Row, now, num, numOrNull, objectOf, refreshCounts, run, textOrNull } from './move-ledger-rows.js';
import { recordListing, recordTargetKeys } from './move-ledger-passes.js';
import type {
  LedgerObject,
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
  last_pass INTEGER NOT NULL DEFAULT 0,
  started_pass INTEGER NOT NULL DEFAULT 0,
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
  first_pass INTEGER NOT NULL,
  changed_pass INTEGER NOT NULL,
  pass INTEGER NOT NULL,
  PRIMARY KEY (move_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS storage_move_objects_state ON storage_move_objects (move_id, state, key);
CREATE TABLE IF NOT EXISTS storage_move_target_keys (
  move_id TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (move_id, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS storage_move_ref_writes (
  move_id TEXT NOT NULL,
  key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (move_id, key, sha256)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS storage_move_saved_refs (
  move_id TEXT NOT NULL,
  key TEXT NOT NULL,
  body BLOB NOT NULL,
  content_type TEXT,
  PRIMARY KEY (move_id, key)
) WITHOUT ROWID;
`;

/** The move tables on a state database connection, created when missing. */
export function sqliteMoveLedger(db: DatabaseSync): MoveLedger {
  db.exec(MOVE_TABLES_SCHEMA);
  return {
    createMove: async (move) => createMove(db, move),
    getMove: async (id) => readMove(db, id),
    setMoveState: async (id, state, step) => setMoveState(db, id, state, step),
    recordListing: (id, pages) => recordListing(db, id, pages),
    recordTargetKeys: (id, pages) => recordTargetKeys(db, id, pages),
    objectsIn: async (id, state, afterKey, limit) => objectsIn(db, id, state, afterKey, limit),
    markCopied: async (id, key, facts) => markCopied(db, id, key, facts),
    markVerified: async (id, key) => void run(db, VERIFIED_SQL, id, key),
    forget: async (id, key) => void run(db, 'DELETE FROM storage_move_objects WHERE move_id = ? AND key = ?', id, key),
    sizeFacts: async (id, limit) => sizeFacts(db, id, limit),
    refreshCounts: async (id) => refreshCounts(db, id),
    vanishedKeys: async (id, limit) => vanishedKeys(db, id, limit),
  };
}

// ---------------------------------------------------------------- moves

const INSERT_MOVE_SQL = `INSERT INTO storage_moves (id, site, state, step, from_storage, to_storage,
  from_target, to_target, onto_previous, requested_by, started_at, updated_at)
  VALUES (?, ?, 'copying', 'copy', ?, ?, ?, ?, ?, ?, ?, ?)`;

export function createMove(db: DatabaseSync, move: NewMove): MoveRecord {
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

export function moveOf(row: Row): MoveRecord {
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
    lastPass: num(row.last_pass),
    targetListedAt: textOrNull(row.target_listed_at),
    requestedBy: String(row.requested_by),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
  };
}

function setMoveState(db: DatabaseSync, id: string, state: MoveState, step: MoveStep): void {
  run(db, 'UPDATE storage_moves SET state = ?, step = ?, updated_at = ? WHERE id = ?', state, step, now(), id);
}

// ---------------------------------------------------------------- objects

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
  FROM storage_move_objects WHERE move_id = ? AND state = 'listed'`;

function sizeFacts(db: DatabaseSync, id: string, limit: number): { largest: number; overLimit: number } {
  const row = db.prepare(SIZE_FACTS_SQL).get(limit, id) as Row;
  return { largest: num(row.largest), overLimit: num(row.over) };
}

function vanishedKeys(db: DatabaseSync, id: string, limit: number): string[] {
  const pass = readMove(db, id)?.lastPass ?? 0;
  const sql = 'SELECT key FROM storage_move_objects WHERE move_id = ? AND pass < ? ORDER BY key LIMIT ?';
  return (db.prepare(sql).all(id, pass, limit) as Row[]).map((row) => String(row.key));
}
