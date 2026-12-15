// One command at a time per run: build, measure, report-free lifecycle steps (up after the folder exists,
// down) hold the run's lock for their whole duration. The lock is the operating system's, as the engine's
// file lock (src/shared/file-lock.ts): an exclusive SQLite transaction on `run.lock` in the run folder
// (fcntl locks underneath). It names no process or host and is never expired or broken: it ends when its
// holder finishes, or when the holder's process ends, whatever the cause.
import path from 'node:path';

export class RunBusy extends Error {}

/** Runs `fn` holding the lock of the run folder `dir`; refuses at once when another command holds it. */
export async function withRunLock(dir, what, fn) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'run.lock'));
  try {
    try {
      db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
    } catch (error) {
      if (/locked|busy/i.test(error.message)) throw new RunBusy(`refusing ${what}: another command holds this run`);
      throw error;
    }
    try {
      return await fn();
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
