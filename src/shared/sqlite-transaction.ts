// One SQLite transaction on a connection, also inside another one (a savepoint
// nests): what `fn` writes is kept together or not at all.
import type { DatabaseSync } from 'node:sqlite';

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT together');
  try {
    const result = fn();
    db.exec('RELEASE together');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO together; RELEASE together');
    throw error;
  }
}
