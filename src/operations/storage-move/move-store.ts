// The move tables on a site's state database, opened through the state database's own opener
// (`openDatabase(path)`, src/publish/db.ts): the ledger of the copy and the run columns of the switch.
import type { DatabaseSync } from 'node:sqlite';

import { openDatabase } from '../../publish/db.js';
import { sqliteMoveLedger } from './move-ledger.js';
import { ensureRunColumns } from './move-runs.js';
import type { MoveLedger } from './records.js';

export interface MoveStore {
  db: DatabaseSync;
  ledger: MoveLedger;
  close(): void;
}

/** The move tables of the state database at `dbPath`, made when missing. Close it when done. */
export function openMoveStore(dbPath: string): MoveStore {
  const database = openDatabase(dbPath);
  try {
    const ledger = sqliteMoveLedger(database.raw);
    ensureRunColumns(database.raw);
    return { db: database.raw, ledger, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Runs `use` on the move tables of one state database, closed after. */
export async function withMoveStore<T>(dbPath: string, use: (store: MoveStore) => T | Promise<T>): Promise<T> {
  const store = openMoveStore(dbPath);
  try {
    return await use(store);
  } finally {
    store.close();
  }
}
