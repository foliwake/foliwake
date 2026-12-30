// Opening one database from several processes. SQLite waits for an ordinary lock by itself (`busy_timeout`), but not
// for the one that turns on the write-ahead log: with two connections at it, one is refused at once ("database is
// locked"). A new database is in that state, and so is one restored from a backup, whose copy has no such log. The
// setting stays in the file, so only its first opening waits here.
import type { DatabaseSync } from 'node:sqlite';

const BUSY_TIMEOUT_MS = 5000;
const FIRST_PAUSE_MS = 5;
const LONGEST_PAUSE_MS = 100;
const BUSY_CODES: ReadonlySet<number> = new Set([5, 6]); // SQLITE_BUSY, SQLITE_LOCKED; the low byte of extended codes

/** Whether SQLite refused a step because another connection holds the database. */
export function isBusy(error: unknown): boolean {
  const { errcode, message } = (error ?? {}) as { errcode?: unknown; message?: unknown };
  if (typeof errcode === 'number' && BUSY_CODES.has(errcode & 0xff)) return true;
  return typeof message === 'string' && /database (table )?is locked/.test(message);
}

/** Stops this thread: the callers open their database in one step, without an await. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const waitAtMost = (db: DatabaseSync, ms: number): void => db.exec(`PRAGMA busy_timeout = ${Math.ceil(ms)}`);

/**
 * Runs a step on a database, again while the file is busy, for at most `timeoutMs` in all: SQLite's own wait inside a
 * step counts too, so each try may wait only for the time that is left. By a clock that nobody sets.
 */
export function retryWhileBusy<T>(db: DatabaseSync, step: () => T, timeoutMs = 10_000): T {
  const usual = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  const end = performance.now() + timeoutMs;
  try {
    for (let wait = FIRST_PAUSE_MS; ; wait = Math.min(wait * 2, LONGEST_PAUSE_MS)) {
      waitAtMost(db, Math.max(1, end - performance.now()));
      try {
        return step();
      } catch (error) {
        if (!isBusy(error) || performance.now() + wait >= end) throw error;
        pause(wait);
      }
    }
  } finally {
    waitAtMost(db, usual);
  }
}

/**
 * Makes a new connection ready: it waits for the locks of others, its database has a write-ahead log, and `prepare`
 * has run (the tables and columns that the caller needs). It is closed when any of that fails, also for a full disk.
 */
export function useWal(db: DatabaseSync, prepare: () => void = () => {}): void {
  try {
    waitAtMost(db, BUSY_TIMEOUT_MS);
    retryWhileBusy(db, () => db.exec('PRAGMA journal_mode = WAL'), BUSY_TIMEOUT_MS);
    prepare();
  } catch (error) {
    db.close();
    throw error;
  }
}
