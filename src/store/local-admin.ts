// What the filesystem store's port does not offer, for one local bucket folder: list its objects by key,
// count them, check one, delete some, and the free space of its disk. SQL on the store's `objects` table
// (packages/versioned-repository/src/store/filesystem.ts) through a connection of its own, as short as
// one call. A folder without the store's database holds nothing: every answer is empty.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DATABASE_FILE } from '@foliwake/versioned-repository/store/filesystem';

import { rollBack } from '../shared/sqlite-transaction.js';

/** One stored object: its key, size in bytes and the SHA-256 the store recorded (hex). */
export interface LocalObject {
  key: string;
  size: number;
  sha256: string;
}

export interface LocalPageQuery {
  prefix: string;
  /** Only keys after this one (in the store's binary key order); '' for the first page. */
  after: string;
  limit: number;
}

const BUSY_TIMEOUT_MS = 5000;

function withDatabase<T>(root: string, readOnly: boolean, use: (db: DatabaseSync) => T): T | null {
  const file = path.join(root, DATABASE_FILE);
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return use(db);
  } finally {
    db.close();
  }
}

// An object's size. A streamed object (filesystem-chunks.ts: an empty row, whose SHA-256 is not that of no
// bytes, standing for a body kept as chunks) has its size in the `streamed` table, which exists only once the
// store has taken such a body (schema 2).
const EMPTY_SHA256 = createHash('sha256').update(new Uint8Array(0)).digest('hex');
const INLINE_SIZE = 'length(o.bytes)';
const IS_STREAMED = `length(o.bytes) = 0 AND o.sha256 <> '${EMPTY_SHA256}' AND s.size IS NOT NULL`;
const STREAMED_SIZE = `CASE WHEN ${IS_STREAMED} THEN s.size ELSE length(o.bytes) END`;
const STREAMED_JOIN = 'LEFT JOIN streamed s ON s.key = o.key';

const hasStreamedTable = (db: DatabaseSync): boolean =>
  Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'streamed'").get());

/** The size expression and the join it needs, for the schema `db` has. */
function sizeOf(db: DatabaseSync): { size: string; join: string } {
  return hasStreamedTable(db) ? { size: STREAMED_SIZE, join: STREAMED_JOIN } : { size: INLINE_SIZE, join: '' };
}

function listSql(db: DatabaseSync): string {
  const { size, join } = sizeOf(db);
  return `SELECT o.key, ${size} AS size, o.sha256 FROM objects o ${join}
    WHERE o.key >= ? AND o.key > ? ORDER BY o.key LIMIT ?`;
}

/** One page of objects under `prefix`, in key order. Shorter than `limit` only at the end. */
export function listLocalPage(root: string, { prefix, after, limit }: LocalPageQuery): LocalObject[] {
  const rows = withDatabase(root, true, (db) => db.prepare(listSql(db)).all(prefix, after, limit)) ?? [];
  const page: LocalObject[] = [];
  for (const row of rows) {
    const key = String(row.key);
    // Keys come in order: the first one outside the prefix ends the listing.
    if (!key.startsWith(prefix)) break;
    page.push({ key, size: Number(row.size), sha256: String(row.sha256) });
  }
  return page;
}

function countSql(db: DatabaseSync): string {
  const { size, join } = sizeOf(db);
  return `SELECT COUNT(*) AS n, COALESCE(SUM(${size}), 0) AS b FROM objects o ${join}
    WHERE substr(o.key, 1, length(?)) = ?`;
}

/** How many objects are under `prefix`, and their bytes. */
export function countLocal(root: string, prefix: string): { objects: number; bytes: number } {
  const row = withDatabase(root, true, (db) => db.prepare(countSql(db)).get(prefix, prefix));
  return { objects: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0) };
}

/** Whether an object is stored at `key`. */
export function hasLocalObject(root: string, key: string): boolean {
  const row = withDatabase(root, true, (db) => db.prepare('SELECT 1 AS found FROM objects WHERE key = ?').get(key));
  return row !== null && row !== undefined;
}

// As the store's own putIfMatch forgets a streamed object (filesystem-chunks.ts forget): its `streamed` row goes,
// and its chunks stay a day (their time restarts) for readers that still stream them; then a sweep deletes them.
function forgetStreamed(db: DatabaseSync): (key: string) => void {
  const touch = db.prepare('UPDATE chunks SET written_at = ? WHERE blob IN (SELECT blob FROM streamed WHERE key = ?)');
  const remove = db.prepare('DELETE FROM streamed WHERE key = ?');
  return (key) => {
    touch.run(Date.now(), key);
    remove.run(key);
  };
}

/** Deletes the objects at `keys` in one transaction (a streamed object's body record too); answers how many. */
export function deleteLocalObjects(root: string, keys: readonly string[]): number {
  if (keys.length === 0) return 0;
  const deleted = withDatabase(root, false, (db) => {
    const remove = db.prepare('DELETE FROM objects WHERE key = ?');
    const forget = hasStreamedTable(db) ? forgetStreamed(db) : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      let changes = 0;
      for (const key of keys) changes += Number(remove.run(key).changes);
      for (const key of keys) forget?.(key);
      db.exec('COMMIT');
      return changes;
    } catch (error) {
      rollBack(db);
      throw error;
    }
  });
  return deleted ?? 0;
}

/** Bytes free for this process on the disk of `root` (or of its nearest existing parent folder). */
export async function localFreeBytes(root: string): Promise<number> {
  let folder = root;
  while (!existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  const stats = await statfs(folder);
  return Number(stats.bavail) * Number(stats.bsize);
}
