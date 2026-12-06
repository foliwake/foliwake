// What the engine knows about a site's storage without listing its bucket: the last count of its objects
// and the last check of its access. One row per site in the site's state database (`storage_facts`), on the
// state database's own opener. The storage move adds its own tables here later.
import { openDatabase } from '../../publish/db.js';

export interface StorageUsage {
  objects: number;
  bytes: number;
  /** The count stopped at its limit: there are more. */
  truncated: boolean;
  countedAt: string;
}

export interface StorageCheckRecord {
  at: string;
  read: boolean;
  write: boolean;
  /** Who checked: the owner's "Check now", or a storage move. */
  by: 'manual' | 'move';
}

export interface StorageFacts {
  usage: StorageUsage | null;
  lastCheck: StorageCheckRecord | null;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS storage_facts (
  site TEXT PRIMARY KEY,
  objects INTEGER, bytes INTEGER, truncated INTEGER, counted_at TEXT,
  checked_at TEXT, check_read INTEGER, check_write INTEGER, check_by TEXT
)`;

const UPSERT_COUNT = `INSERT INTO storage_facts (site, objects, bytes, truncated, counted_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (site) DO UPDATE SET objects = excluded.objects, bytes = excluded.bytes,
  truncated = excluded.truncated, counted_at = excluded.counted_at`;

const UPSERT_CHECK = `INSERT INTO storage_facts (site, checked_at, check_read, check_write, check_by)
  VALUES (?, ?, ?, ?, ?) ON CONFLICT (site) DO UPDATE SET checked_at = excluded.checked_at,
  check_read = excluded.check_read, check_write = excluded.check_write, check_by = excluded.check_by`;

type Row = Record<string, unknown>;

async function withFacts<T>(dbPath: string, use: (db: ReturnType<typeof openDatabase>['raw']) => T): Promise<T> {
  const database = openDatabase(dbPath);
  try {
    database.raw.exec(SCHEMA);
    return use(database.raw);
  } finally {
    database.close();
  }
}

function usageOf(row: Row): StorageUsage | null {
  if (row.counted_at === null || row.counted_at === undefined) return null;
  const truncated = Number(row.truncated) === 1;
  return { objects: Number(row.objects), bytes: Number(row.bytes), truncated, countedAt: String(row.counted_at) };
}

function checkOf(row: Row): StorageCheckRecord | null {
  if (row.checked_at === null || row.checked_at === undefined) return null;
  const by = row.check_by === 'move' ? 'move' : 'manual';
  return { at: String(row.checked_at), read: Number(row.check_read) === 1, write: Number(row.check_write) === 1, by };
}

/** The site's last count and last check; nulls when there are none yet. */
export async function readStorageFacts(dbPath: string, site: string): Promise<StorageFacts> {
  const row = await withFacts(dbPath, (db) => db.prepare('SELECT * FROM storage_facts WHERE site = ?').get(site));
  if (!row) return { usage: null, lastCheck: null };
  return { usage: usageOf(row as Row), lastCheck: checkOf(row as Row) };
}

export async function recordStorageUsage(dbPath: string, site: string, usage: StorageUsage): Promise<void> {
  const values = [site, usage.objects, usage.bytes, usage.truncated ? 1 : 0, usage.countedAt] as const;
  await withFacts(dbPath, (db) => db.prepare(UPSERT_COUNT).run(...values));
}

export async function recordStorageCheck(dbPath: string, site: string, check: StorageCheckRecord): Promise<void> {
  const values = [site, check.at, check.read ? 1 : 0, check.write ? 1 : 0, check.by] as const;
  await withFacts(dbPath, (db) => db.prepare(UPSERT_CHECK).run(...values));
}
