// Opening the acquisition's SQLite files (cache.db, hosts.db) safely when
// several processes open the same new file at once. busy_timeout covers
// ordinary lock waits; the first switch to WAL and the first schema creation
// can still answer SQLITE_BUSY/LOCKED at once (no busy handler for those
// lock upgrades), so the setup is retried for a bounded time.
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { retryWhileBusy } from '../../shared/sqlite-wal.js';

/** A short write transaction, tried again while the file is busy. */
export function shortWrite(db: DatabaseSync, work: () => void): void {
  retryWhileBusy(db, () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      work();
      db.exec('COMMIT');
    } catch (error) {
      rollBack(db);
      throw error;
    }
  });
}

/** Opens `file` with a busy timeout and WAL, then runs `schema` (statements with IF NOT EXISTS), all retried while busy. */
export function openDatabase(file: string, busyTimeoutMs: number, schema: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    retryWhileBusy(db, () => db.exec('PRAGMA journal_mode = WAL;'));
    shortWrite(db, () => db.exec(schema));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
