// Columns that a newer version adds to a table of an older one.
import type { DatabaseSync } from 'node:sqlite';

export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some(({ name }) => name === column);
}

/**
 * Adds a column. Another process that opens the same table may have added it since the caller looked: its ALTER then
 * fails as a duplicate column, which is done.
 */
export function addColumn(db: DatabaseSync, table: string, column: string, type: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (error) {
    if (!/duplicate column/i.test(String(error))) throw error;
  }
}

/** Forward only: rows written before the column have NULL, or the default that `type` names. */
export function addMissingColumn(db: DatabaseSync, table: string, column: string, type: string): void {
  if (!hasColumn(db, table, column)) addColumn(db, table, column, type);
}
