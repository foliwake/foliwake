// The tables and indexes of the sign-in library (Better Auth) in the server's sign-in database, made or upgraded before
// anything uses it. The library looks what is missing and then creates it, one statement after the other: it expects
// neither another process nor a stop in between, and an index that is missing from a table that exists is never made
// again. So one process at a time does it, under a lock that ends with its process, in one transaction; and the indexes
// are compared with those of a new database.
import { chmodSync, closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { getMigrations } from 'better-auth/db/migration';

import { withFileLock } from '../shared/file-lock.js';
import { rollBack } from '../shared/sqlite-transaction.js';
import { useWal } from '../shared/sqlite-wal.js';

type SignInOptions = Omit<Parameters<typeof getMigrations>[0], 'database'>;

const LOCK_WAIT_MS = 30_000;

const migrate = async (database: DatabaseSync, options: SignInOptions): Promise<void> =>
  (await getMigrations({ ...options, database })).runMigrations();

const INDEXES = "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL";

/** The indexes that the library makes in a new database: name and statement. */
async function expectedIndexes(options: SignInOptions): Promise<Array<{ name: string; sql: string }>> {
  const empty = new DatabaseSync(':memory:');
  try {
    await migrate(empty, options);
    return empty
      .prepare(INDEXES)
      .all()
      .map((row) => ({ name: String(row.name), sql: String(row.sql) }));
  } finally {
    empty.close();
  }
}

async function bringUpToDate(database: DatabaseSync, options: SignInOptions): Promise<void> {
  const expected = await expectedIndexes(options);
  database.exec('BEGIN IMMEDIATE');
  try {
    await migrate(database, options);
    const present = new Set(
      database
        .prepare(INDEXES)
        .all()
        .map((row) => row.name),
    );
    for (const { name, sql } of expected) if (!present.has(name)) database.exec(sql);
    database.exec('COMMIT');
  } catch (error) {
    rollBack(database);
    throw error;
  }
}

/** Makes the database at `file` ready for the library, or changes nothing. */
export async function prepareSignInTables(file: string, options: SignInOptions): Promise<void> {
  const lock = `${file}.lock`;
  closeSync(openSync(lock, 'a', 0o600));
  chmodSync(lock, 0o600); // private, as the database beside it, also one from another umask
  const prepare = async (): Promise<void> => {
    const database = new DatabaseSync(file);
    useWal(database);
    try {
      await bringUpToDate(database, options);
    } finally {
      database.close();
    }
  };
  await withFileLock(lock, prepare, { waitMs: LOCK_WAIT_MS });
}
