// A read-only opening of an existing filesystem store (filesystem.ts), for readers that must change nothing: the
// root is never created, the database is never created, initialised, migrated or switched to another journal mode,
// and SQLite opens it read-only. The checks of the files and of the schema are the store's own (filesystem-files.ts,
// filesystem-schema.ts). It answers reads only, and its connection is closed by its caller. SQLite is loaded by
// filesystem.ts alone, which passes the opener in.
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { chunkTables } from './filesystem-chunks.js';
import { checkSidecars, checkedRoot, privateFile, sameFile } from './filesystem-files.js';
import { createReads } from './filesystem-reads.js';
import { FilesystemStoreError, existingStore } from './filesystem-schema.js';
import type { Store } from './types.js';

export interface ReadOnlyFilesystemStore extends Pick<
  Store,
  'get' | 'head' | 'getStream' | 'heldByStream' | 'readBounded'
> {
  readonly kind: 'filesystem-read-only';
  readonly root: string;
  readonly rootId: string;
  close(): void;
}

export interface ReadOnlyOpening {
  /** The store directory; it must exist. */
  root: string;
  /** The database file's name in it. */
  databaseFile: string;
  /** How long the schema check waits for another connection's lock (ms). */
  busyTimeoutMs: number;
  /** Test hook: called right after SQLite opened the database, before any check of the connection. */
  afterOpen?(): void;
}

/** Opens the database file read-only; filesystem.ts, the one module that loads SQLite, passes it in. */
export type OpenDatabase = (database: string) => DatabaseSync;

function replaced(database: string): FilesystemStoreError {
  return new FilesystemStoreError('identity_changed', `${database} was replaced while the store was opened`);
}

/** The checked database file of an existing store; refused when there is none. */
function existingDatabase(database: string) {
  checkSidecars(database);
  const before = privateFile(database);
  if (!before) throw new FilesystemStoreError('not_a_store', `${database} does not exist: there is no store here`);
  return before;
}

/** The file is checked against `before`, its identity before SQLite opened it, after the open and after the check. */
function checkedConnection(db: DatabaseSync, opening: ReadOnlyOpening, resolved: string, before: Stats) {
  const database = path.join(resolved, opening.databaseFile);
  const after = privateFile(database);
  if (!after || !sameFile(before, after)) throw replaced(database);
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(opening.busyTimeoutMs))}`);
  const rootId = existingStore(db, database, resolved);
  checkSidecars(database);
  const reopened = privateFile(database);
  if (!reopened || !sameFile(before, reopened)) throw replaced(database);
  return rootId;
}

/** Opens an existing store read-only. Throws FilesystemStoreError (or StoreError when locked) and changes nothing. */
export function openReadOnly(opening: ReadOnlyOpening, openDatabase: OpenDatabase): ReadOnlyFilesystemStore {
  const resolved = checkedRoot(path.resolve(opening.root));
  const database = path.join(resolved, opening.databaseFile);
  const before = existingDatabase(database);
  const db = openDatabase(database);
  let rootId: string;
  try {
    opening.afterOpen?.();
    rootId = checkedConnection(db, opening, resolved, before);
  } catch (error) {
    db.close();
    throw error;
  }
  const reads = createReads(db, chunkTables(db), () => {});
  return { kind: 'filesystem-read-only', root: resolved, rootId, ...reads, close: () => db.close() };
}
