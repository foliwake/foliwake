// SQLite transactions on a connection.
import type { DatabaseSync } from 'node:sqlite';

/**
 * Undoes the open transaction, if there is one still: SQLite ends it by itself when the disk is full, and a rollback
 * after that would fail and hide why.
 */
export function rollBack(db: DatabaseSync): void {
  if (db.isTransaction) db.exec('ROLLBACK');
}

/** The same for what was done since a savepoint; the work before it stays, when it is still there. */
export function rollBackTo(db: DatabaseSync, savepoint: string): void {
  if (db.isTransaction) db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
}

/** Also inside another transaction (a savepoint nests): what `fn` writes is kept together or not at all. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT together');
  try {
    const result = fn();
    db.exec('RELEASE together');
    return result;
  } catch (error) {
    rollBackTo(db, 'together');
    throw error;
  }
}
