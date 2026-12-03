// Opening the acquisition's SQLite files (cache.db, hosts.db) safely when
// several processes open the same new file at once. busy_timeout covers
// ordinary lock waits; the first switch to WAL and the first schema creation
// can still answer SQLITE_BUSY/LOCKED at once (no busy handler for those
// lock upgrades), so the setup is retried for a bounded time.
import { DatabaseSync } from 'node:sqlite';

const BUSY = new Set([5, 6]); // SQLITE_BUSY, SQLITE_LOCKED

const isBusy = (error: unknown): boolean => {
  const e = error as { errcode?: unknown; message?: unknown };
  return (typeof e?.errcode === 'number' && BUSY.has(e.errcode & 0xff)) || (typeof e?.message === 'string' && /database is locked|database table is locked/.test(e.message));
};

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs a synchronous SQLite step, retrying while the file is busy (bounded). */
export function retryBusy<T>(fn: () => T, timeoutMs = 10_000): T {
  const until = Date.now() + timeoutMs;
  let wait = 5;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (!isBusy(error) || Date.now() + wait > until) throw error;
      pause(wait);
      wait = Math.min(wait * 2, 100);
    }
  }
}

/** Opens `file` with a busy timeout and WAL, then runs `schema` (statements with IF NOT EXISTS), all retried while busy. */
export function openDatabase(file: string, busyTimeoutMs: number, schema: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    retryBusy(() => db.exec('PRAGMA journal_mode = WAL;'));
    retryBusy(() => {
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
