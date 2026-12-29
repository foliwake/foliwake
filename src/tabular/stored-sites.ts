// The sites of a server's site store, read for the secret check of `foliwake index build` without touching the
// store: the database is opened read-only, must already be a Foliwake site store (its tables and schema
// version), and nothing is created, migrated or re-permissioned. A missing or unrelated database is refused.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;

type Row = Record<string, string | number | null>;

function refusal(message: string): Error {
  return Object.assign(new Error(message), { code: 'CONFIG_INVALID' });
}

function tables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[];
  return new Set(rows.map((row) => String(row.name)));
}

function schemaVersion(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT value FROM site_store WHERE key = 'schema'").get() as Row | undefined;
  return row === undefined ? null : Number(row.value);
}

/** The stored site entries (as written), in store order; a refusal unless `file` is an initialized site store. */
export function readStoredSites(file: string): unknown[] {
  if (!existsSync(file)) throw refusal(`the site store ${file} does not exist`);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw refusal(`the site store ${file} cannot be opened read-only`);
  }
  try {
    return storedSitesIn(db, file);
  } finally {
    db.close();
  }
}

/** The same from an open connection to `file`. */
export function storedSitesIn(db: DatabaseSync, file: string): unknown[] {
  const known = tables(db);
  if (!known.has('sites') || !known.has('site_store') || schemaVersion(db) !== SCHEMA_VERSION) {
    throw refusal(`${file} is not an initialized Foliwake site store`);
  }
  const rows = db.prepare('SELECT entry FROM sites ORDER BY rowid').all() as Row[];
  return rows.map((row) => JSON.parse(String(row.entry)) as unknown);
}
