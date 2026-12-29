// Opening the site's state database for the sources code.
//
// Every connection waits a bounded time for a busy database instead of
// failing at once with "database is locked": another process (the admin, a
// CLI command, a sync) may hold a write transaction for a moment.
//
// Pure status readers open the database read-only: no migration, no table
// creation and no hidden write can happen through them, and a missing
// database is never created (the caller gets null). SQLite may still create
// its own `-wal`/`-shm` coordination files next to a WAL-mode database; it
// never writes to the database file itself.
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

/** How long a state-database connection waits for a lock held by another connection (ms). */
export const STATE_BUSY_TIMEOUT_MS = 5000;

/** Sets the bounded busy timeout on a fresh connection, before its first statement. */
export function setBusyTimeout(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${STATE_BUSY_TIMEOUT_MS};`);
}

/** Runs `read` on the state database without writing to it; a missing one is not created: `read` gets an empty one. */
export async function readingState<T>(dbPath: string, read: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = (await openStateReadOnly(dbPath)) ?? new DatabaseSync(':memory:');
  try {
    return await read(db);
  } finally {
    db.close();
  }
}

/** A read-only connection to an existing state database, or null when it does not exist (never created). */
export async function openStateReadOnly(dbPath: string): Promise<DatabaseSync | null> {
  if (!existsSync(dbPath)) return null;
  // Loaded here, like the publisher: importing node:sqlite warns on Node 22.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    setBusyTimeout(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
