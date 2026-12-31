// A lock beside a file that several processes replace (the project
// configuration: admin edits, setup, `sites.create`; a site's creation). Its
// holder writes only while it holds the lock, so a check of the file's revision
// and the rename after it cannot interleave with another writer's.
//
// The lock is the operating system's: an exclusive SQLite transaction on a small
// database file beside the protected one (fcntl locks underneath). It is never
// expired or broken by anyone: it ends when its holder commits, or when the
// holder's process ends, whatever the cause. The lock file itself stays; removing
// it would let two writers lock two different files.

import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { rollBack } from './sqlite-transaction.js';

export class FileLockBusy extends Error {}

/** `onWait`: called once when the lock is held by another writer and this one starts to wait. */
export async function withFileLock<T>(lock: string, fn: () => Promise<T>, { waitMs = 10_000, onWait }: { waitMs?: number; onWait?: () => void } = {}): Promise<T> {
  // Loaded here, like the publisher's database: importing node:sqlite warns on Node 22.
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(path.dirname(lock), { recursive: true });
  const db = new DatabaseSync(lock);
  try {
    const deadline = Date.now() + waitMs;
    let waiting = false;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      try {
        // EXCLUSIVE takes the write lock at once (rollback journal); a busy one is reported at once.
        db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if (!/locked|busy/i.test((error as Error).message)) throw error;
        if (Date.now() > deadline) throw new FileLockBusy(`${lock} is held by another writer`);
        if (!waiting) onWait?.();
        waiting = true;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    try {
      return await fn();
    } finally {
      rollBack(db);
    }
  } finally {
    db.close();
  }
}
