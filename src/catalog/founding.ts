// The record that a site began to found a catalog in a storage (docs/contracts/media-catalog.md §2.4), in the site's
// state database: written under the site's lease before the first request of a founding leaves the process. From then
// on that storage may hold a catalog, whatever a listing of it shows: a request of a writer that died can still land.
// So a storage reset, which would use the same keys again, is refused for that storage. The record is never taken back.
import type { DatabaseSync } from 'node:sqlite';

/** The table of these records; a reset of other storage keeps it (operations/storage-reset.ts). */
export const FOUNDINGS_TABLE = 'catalog_foundings';

const SCHEMA = `CREATE TABLE IF NOT EXISTS ${FOUNDINGS_TABLE} (
  storage_target TEXT PRIMARY KEY,
  began_at TEXT NOT NULL
)`;
const INSERT_SQL = `INSERT OR IGNORE INTO ${FOUNDINGS_TABLE} (storage_target, began_at) VALUES (?, ?)`;
const TABLE_SQL = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?";

/** Records that a catalog may be founded in `storageTarget` from now on. */
export function recordFounding(db: DatabaseSync, storageTarget: string): void {
  db.exec(SCHEMA);
  db.prepare(INSERT_SQL).run(storageTarget, new Date().toISOString());
}

/** Whether a founding was ever begun in `storageTarget`; reads only. */
export function hasFounding(db: DatabaseSync, storageTarget: string): boolean {
  if (db.prepare(TABLE_SQL).get(FOUNDINGS_TABLE) === undefined) return false;
  return db.prepare(`SELECT 1 FROM ${FOUNDINGS_TABLE} WHERE storage_target = ?`).get(storageTarget) !== undefined;
}
