// Columns that a newer version adds to a table of an older one.
import type { DatabaseSync } from 'node:sqlite';

const columnsOf = (db: DatabaseSync, table: string): ReadonlySet<unknown> =>
  new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name }) => name),
  );

export const hasColumn = (db: DatabaseSync, table: string, column: string): boolean => columnsOf(db, table).has(column);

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

/** Forward only: rows written before a column have NULL, or the default that its type names. */
export function addMissingColumns(db: DatabaseSync, table: string, columns: Iterable<readonly [string, string]>): void {
  const present = columnsOf(db, table);
  for (const [name, type] of columns) if (!present.has(name)) addColumn(db, table, name, type);
}

export const addMissingColumn = (db: DatabaseSync, table: string, column: string, type: string): void =>
  addMissingColumns(db, table, [[column, type]]);
