// Opening the acquisition's SQLite files (cache.db, hosts.db) safely when
// several processes open the same new file at once. busy_timeout covers
// ordinary lock waits; the first switch to WAL and the first schema creation
// can still answer SQLITE_BUSY/LOCKED at once (no busy handler for those
// lock upgrades), so the setup is retried for a bounded time.
import { DatabaseSync } from 'node:sqlite';

import { retryWhileBusy } from '../../shared/sqlite-wal.js';

export { retryWhileBusy };

/** Opens `file` with a busy timeout and WAL, then runs `schema` (statements with IF NOT EXISTS), all retried while busy. */
export function openDatabase(file: string, busyTimeoutMs: number, schema: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    retryWhileBusy(db, () => db.exec('PRAGMA journal_mode = WAL;'));
    retryWhileBusy(db, () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(schema);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // not in a transaction
        }
        throw error;
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
