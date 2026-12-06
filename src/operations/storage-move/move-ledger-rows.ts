// Row helpers of the move tables (./move-ledger.ts): typed reads of SQLite values, one statement run, an
// object row, and the move row's counters recomputed from the object rows.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import type { LedgerObject, MoveCounts, ObjectState } from './records.js';

export type Row = Record<string, SQLInputValue>;

export const now = (): string => new Date().toISOString();
export const num = (value: SQLInputValue | undefined): number => Number(value ?? 0);
export const numOrNull = (value: SQLInputValue | undefined): number | null => (value === null ? null : num(value));
export const textOrNull = (value: SQLInputValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

/** Runs one statement; answers how many rows it changed. */
export function run(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

/** Runs one statement with named parameters (`:name`). */
export function runNamed(db: DatabaseSync, sql: string, params: Record<string, SQLInputValue>): number {
  return Number(db.prepare(sql).run(params).changes);
}

export function objectOf(row: Row): LedgerObject {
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

const COUNTS_SQL = `SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes,
  COALESCE(SUM(state != 'listed'), 0) AS copied,
  COALESCE(SUM(CASE WHEN state != 'listed' THEN size END), 0) AS copied_bytes,
  COALESCE(SUM(state = 'verified'), 0) AS verified
  FROM storage_move_objects WHERE move_id = ?`;

const UPDATE_COUNTS_SQL = `UPDATE storage_moves SET objects_total = ?, bytes_total = ?, objects_copied = ?,
  bytes_copied = ?, objects_verified = ?, updated_at = ? WHERE id = ?`;

/** Recomputes the move row's counters from its object rows and answers them. */
export function refreshCounts(db: DatabaseSync, id: string): MoveCounts {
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
