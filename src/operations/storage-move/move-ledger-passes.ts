// Listing passes in the move ledger. A pass takes a new number before it records anything, and becomes the
// move's last complete pass only when its listing ended: an interrupted pass leaves rows marked with a number
// that no complete pass has, so the next pass (a new number) sees them as not listed again. Its delta is
// computed against the last complete pass from what the rows record (when each key was first seen and last
// changed), so changes an interrupted pass already wrote still count.
//
// The target's keys are recorded once, apart from the source's: a key the target held is the target's own for
// the whole move, whichever pass first shows it in the source.
import type { DatabaseSync } from 'node:sqlite';

import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { inTransaction } from '../../shared/sqlite-transaction.js';
import { type Row, now, num, objectOf, refreshCounts, run, runNamed } from './move-ledger-rows.js';
import type { LedgerObject, ListedObject, ListingDelta } from './records.js';

function passesOf(db: DatabaseSync, id: string): { last: number; started: number; targetListed: boolean } {
  const sql = 'SELECT last_pass, started_pass, target_listed_at FROM storage_moves WHERE id = ?';
  const row = db.prepare(sql).get(id) as Row | undefined;
  return { last: num(row?.last_pass), started: num(row?.started_pass), targetListed: Boolean(row?.target_listed_at) };
}

/** Takes the next pass number (committed before any row is written). */
function startPass(db: DatabaseSync, id: string): { pass: number; last: number } {
  const { last, started } = passesOf(db, id);
  const pass = started + 1;
  run(db, 'UPDATE storage_moves SET started_pass = ?, updated_at = ? WHERE id = ?', pass, now(), id);
  return { pass, last };
}

/** Records one listing pass of the source and answers what changed since the last complete pass. */
export async function recordListing(
  db: DatabaseSync,
  id: string,
  pages: AsyncIterable<ListedObject[]>,
): Promise<ListingDelta> {
  const { pass, last } = startPass(db, id);
  for await (const page of pages) inTransaction(db, () => page.forEach((item) => upsertListed(db, id, item, pass)));
  run(db, 'UPDATE storage_moves SET last_pass = ?, updated_at = ? WHERE id = ?', pass, now(), id);
  return deltaOf(db, id, pass, last);
}

const DELTA_SQL = `SELECT COALESCE(SUM(pass = :pass AND first_pass > :last), 0) AS added,
  COALESCE(SUM(pass = :pass AND first_pass <= :last AND changed_pass > :last), 0) AS changed,
  COALESCE(SUM(pass < :pass), 0) AS vanished
  FROM storage_move_objects WHERE move_id = :id`;

function deltaOf(db: DatabaseSync, id: string, pass: number, last: number): ListingDelta {
  const row = db.prepare(DELTA_SQL).get({ pass, last, id }) as Row;
  const { objectsTotal, bytesTotal } = refreshCounts(db, id);
  const counts = { added: num(row.added), changed: num(row.changed), vanished: num(row.vanished) };
  return { pass, ...counts, objects: objectsTotal, bytes: bytesTotal };
}

const INSERT_OBJECT_SQL = `INSERT INTO storage_move_objects
  (move_id, key, size, sha256, state, mutable, preexisting, first_pass, changed_pass, pass)
  VALUES (:id, :key, :size, :sha, 'listed', :mutable,
    EXISTS (SELECT 1 FROM storage_move_target_keys WHERE move_id = :id AND key = :key), :pass, :pass, :pass)`;
const RELIST_OBJECT_SQL = `UPDATE storage_move_objects SET size = ?, sha256 = ?, state = 'listed', changed_pass = ?,
  pass = ? WHERE move_id = ? AND key = ?`;
/** Seen unchanged: its size is refreshed too (a mutable key's waits for the final pass, which reserves by it). */
const SEEN_OBJECT_SQL = 'UPDATE storage_move_objects SET size = ?, pass = ? WHERE move_id = ? AND key = ?';

function upsertListed(db: DatabaseSync, id: string, item: ListedObject, pass: number): void {
  const known = db.prepare('SELECT * FROM storage_move_objects WHERE move_id = ? AND key = ?').get(id, item.key);
  const sha = item.sha256 ?? null;
  if (!known) {
    const mutable = Number(isMutableKey(item.key));
    runNamed(db, INSERT_OBJECT_SQL, { id, key: item.key, size: item.size, sha, mutable, pass });
  } else if (hasChanged(objectOf(known as Row), item)) {
    run(db, RELIST_OBJECT_SQL, item.size, sha, pass, pass, id, item.key);
  } else {
    run(db, SEEN_OBJECT_SQL, item.size, pass, id, item.key);
  }
}

/** A mutable key may change in place without changing its size: once copied, it is checked on every pass. */
function hasChanged(known: LedgerObject, listed: ListedObject): boolean {
  if (known.mutable) return known.state !== 'listed';
  if (known.size !== listed.size) return true;
  return Boolean(listed.sha256 && known.sha256 && listed.sha256 !== known.sha256);
}

const TARGET_KEY_SQL = 'INSERT OR IGNORE INTO storage_move_target_keys (move_id, key) VALUES (?, ?)';
const PREEXISTING_SQL = 'UPDATE storage_move_objects SET preexisting = 1 WHERE move_id = ? AND key = ?';

function recordTargetKey(db: DatabaseSync, id: string, key: string): number {
  run(db, PREEXISTING_SQL, id, key);
  return run(db, TARGET_KEY_SQL, id, key);
}

/** Records the target's keys once per move (a listing that was interrupted is recorded again in full). */
export async function recordTargetKeys(
  db: DatabaseSync,
  id: string,
  pages: AsyncIterable<{ key: string }[]>,
): Promise<number> {
  if (passesOf(db, id).targetListed) return 0;
  let recorded = 0;
  for await (const page of pages) {
    recorded += inTransaction(db, () => page.reduce((sum, item) => sum + recordTargetKey(db, id, item.key), 0));
  }
  run(db, 'UPDATE storage_moves SET target_listed_at = ?, updated_at = ? WHERE id = ?', now(), now(), id);
  return recorded;
}
