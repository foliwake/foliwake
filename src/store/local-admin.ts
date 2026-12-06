// What the filesystem store's port does not offer, for one local bucket folder: list its objects by key,
// count them, check one, delete some, and the free space of its disk. SQL on the store's `objects` table
// (packages/versioned-repository/src/store/filesystem.ts) through a connection of its own, as short as
// one call. A folder without the store's database holds nothing: every answer is empty.
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DATABASE_FILE } from '@foliwake/versioned-repository/store/filesystem';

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

const LIST_SQL =
  'SELECT key, length(bytes) AS size, sha256 FROM objects WHERE key >= ? AND key > ? ORDER BY key LIMIT ?';

/** One page of objects under `prefix`, in key order. Shorter than `limit` only at the end. */
export function listLocalPage(root: string, { prefix, after, limit }: LocalPageQuery): LocalObject[] {
  const rows = withDatabase(root, true, (db) => db.prepare(LIST_SQL).all(prefix, after, limit)) ?? [];
  const page: LocalObject[] = [];
  for (const row of rows) {
    const key = String(row.key);
    // Keys come in order: the first one outside the prefix ends the listing.
    if (!key.startsWith(prefix)) break;
    page.push({ key, size: Number(row.size), sha256: String(row.sha256) });
  }
  return page;
}

const COUNT_SQL =
  'SELECT COUNT(*) AS n, COALESCE(SUM(length(bytes)), 0) AS b FROM objects WHERE substr(key, 1, length(?)) = ?';

/** How many objects are under `prefix`, and their bytes. */
export function countLocal(root: string, prefix: string): { objects: number; bytes: number } {
  const row = withDatabase(root, true, (db) => db.prepare(COUNT_SQL).get(prefix, prefix));
  return { objects: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0) };
}

/** Whether an object is stored at `key`. */
export function hasLocalObject(root: string, key: string): boolean {
  const row = withDatabase(root, true, (db) => db.prepare('SELECT 1 AS found FROM objects WHERE key = ?').get(key));
  return row !== null && row !== undefined;
}

/** Deletes the objects at `keys` in one transaction; answers how many there were. */
export function deleteLocalObjects(root: string, keys: readonly string[]): number {
  if (keys.length === 0) return 0;
  const deleted = withDatabase(root, false, (db) => {
    const remove = db.prepare('DELETE FROM objects WHERE key = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      let changes = 0;
      for (const key of keys) changes += Number(remove.run(key).changes);
      db.exec('COMMIT');
      return changes;
    } catch (error) {
      db.exec('ROLLBACK');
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

/** A read of at most `maxBytes`: the object, or only its size when it is larger (its bytes are not loaded). */
export type LocalBoundedRead =
  | { status: 'ok'; body: Buffer; token: string; contentType: string | null }
  | { status: 'missing' }
  | { status: 'larger'; size: number };

// The length is checked in the same query: a larger object's bytes are never materialised.
const BOUNDED_SQL = `SELECT token, content_type, length(bytes) AS size,
  CASE WHEN length(bytes) <= ? THEN bytes END AS bytes FROM objects WHERE key = ?`;

/** The object at `key` if it has at most `maxBytes`; otherwise its size only. */
export function readLocalBounded(root: string, key: string, maxBytes: number): LocalBoundedRead {
  const row = withDatabase(root, true, (db) => db.prepare(BOUNDED_SQL).get(maxBytes, key));
  if (!row) return { status: 'missing' };
  if (row.bytes === null) return { status: 'larger', size: Number(row.size) };
  const body = Buffer.from(row.bytes as Uint8Array);
  return { status: 'ok', body, token: String(row.token), contentType: (row.content_type as string | null) ?? null };
}
