// The schema of the filesystem store (filesystem.ts): what an existing database must be exactly, how a new one is
// made, and why a root or its database is refused. Schema 2 adds the tables of streamed objects (filesystem-chunks.ts).
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { StoreError } from './errors.js';
import { CHUNK_SCHEMA_ENTRIES, inReadTransaction } from './filesystem-chunks.js';
import { sqliteMessage } from './filesystem-reads.js';
import type { FilesystemHooks } from './filesystem.js';

/** Schema 1: objects in their rows. Schema 2 adds the tables of streamed objects (filesystem-chunks.ts). */
const SCHEMA = 1;
export const SCHEMA_WITH_CHUNKS = 2;
// The exact schema. An existing database must match it entry for entry (sqlite_master keeps the
// statement text), so a same-named table with another definition (e.g. COLLATE NOCASE keys, other
// constraints, a non-STRICT table) and any extra index, trigger or view are refused.
const OBJECTS_DDL =
  'CREATE TABLE objects (key TEXT PRIMARY KEY COLLATE BINARY, token TEXT NOT NULL, content_type TEXT, ' +
  'bytes BLOB NOT NULL, sha256 TEXT NOT NULL, written_at INTEGER) STRICT';
const META_DDL = 'CREATE TABLE meta (root_id TEXT NOT NULL, root_path TEXT NOT NULL, schema INTEGER NOT NULL) STRICT';
const SQLITE_STAT_TABLES = new Set(['sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4']);
type SchemaEntry = { type: string; name: string; tbl_name: string; sql: string | null };
const EXPECTED_SCHEMA: SchemaEntry[] = [
  { type: 'index', name: 'sqlite_autoindex_objects_1', tbl_name: 'objects', sql: null },
  { type: 'table', name: 'meta', tbl_name: 'meta', sql: META_DDL },
  { type: 'table', name: 'objects', tbl_name: 'objects', sql: OBJECTS_DDL },
];
const byTypeAndName = (a: SchemaEntry, b: SchemaEntry): number =>
  a.type === b.type ? (a.name < b.name ? -1 : 1) : a.type < b.type ? -1 : 1;
const EXPECTED_SCHEMA_WITH_CHUNKS = [...EXPECTED_SCHEMA, ...CHUNK_SCHEMA_ENTRIES].sort(byTypeAndName);

/** The schema version whose exact entries `found` are; null when it is neither. */
function schemaOfEntries(found: SchemaEntry[]): number | null {
  const text = JSON.stringify(found);
  if (text === JSON.stringify(EXPECTED_SCHEMA)) return SCHEMA;
  return text === JSON.stringify(EXPECTED_SCHEMA_WITH_CHUNKS) ? SCHEMA_WITH_CHUNKS : null;
}

/** Why a root or its database was refused. */
export type FilesystemStoreProblem =
  | 'root_not_directory'
  | 'root_not_private'
  | 'foreign_owner'
  | 'not_regular_file'
  | 'file_not_private'
  | 'hard_linked'
  | 'identity_changed'
  | 'root_mismatch'
  | 'not_a_store'
  | 'unknown_schema';

/** The root or its database cannot be used safely; nothing was written. */
export class FilesystemStoreError extends Error {
  readonly problem: FilesystemStoreProblem;

  constructor(problem: FilesystemStoreProblem, message: string, { cause }: { cause?: unknown } = {}) {
    super(message, { cause });
    this.name = 'FilesystemStoreError';
    this.problem = problem;
  }
}

/**
 * Checks an existing store, or creates the schema of a new one. Nothing persistent changes before
 * the check: an existing database is only read until it is known to be this store (exact schema,
 * one meta row, the same root), so a refused foreign database keeps its bytes and journal mode.
 * "No schema at all" is the only state treated as uninitialised (a crash during initialisation
 * rolls back to it); it is then switched to WAL and created in one exclusive transaction, which
 * re-checks under the lock. Later opens take no write lock.
 */
export function initialise(
  db: DatabaseSync,
  database: string,
  resolved: string,
  hooks: FilesystemHooks,
): { rootId: string; createdSchema: boolean } {
  try {
    const createdSchema = schemaEntries(db).length === 0 && createSchema(db, database, resolved, hooks);
    // The schema and the meta row in one read: another process may upgrade the schema in between.
    const rootId = inReadTransaction(db, () => checkedStore(db, database, resolved));
    // This is our store: WAL (already set when it was created) and full synchronous commits.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    return { rootId, createdSchema };
  } catch (error) {
    if (error instanceof FilesystemStoreError || error instanceof StoreError) throw error;
    if ((error as { errcode?: number }).errcode === 26) {
      throw new FilesystemStoreError('not_a_store', `${database} is not an SQLite database`, { cause: error });
    }
    throw error;
  }
}

/**
 * The root id of an existing store, checked by reading only (exact schema, one meta row, the same root): never
 * created, migrated or switched to another journal mode. An empty or foreign database is refused.
 */
export function existingStore(db: DatabaseSync, database: string, resolved: string): string {
  try {
    return inReadTransaction(db, () => checkedStore(db, database, resolved));
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 26) {
      throw new FilesystemStoreError('not_a_store', `${database} is not an SQLite database`, { cause: error });
    }
    throw error;
  }
}

// Every schema object counts, except the statistics tables SQLite itself creates for ANALYZE
// (exact names, tables only; a user object named like them is not hidden).
function schemaEntries(db: DatabaseSync): SchemaEntry[] {
  const all = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
  return (all as SchemaEntry[]).filter((e) => !(e.type === 'table' && SQLITE_STAT_TABLES.has(e.name)));
}

// A new store: switched to WAL and created in one exclusive transaction, which re-checks under the lock.
// True when this process created it.
function createSchema(db: DatabaseSync, database: string, resolved: string, hooks: FilesystemHooks): boolean {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    const message = `${database}: could not lock the new store to initialise it (${sqliteMessage(error)})`;
    throw new StoreError('unavailable', message, { cause: error });
  }
  try {
    // Another process may have initialised it while this one waited for the lock.
    const isEmpty = schemaEntries(db).length === 0;
    if (isEmpty) writeSchema(db, resolved, hooks);
    db.exec('COMMIT');
    return isEmpty;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // No transaction left to roll back.
    }
    throw error;
  }
}

function writeSchema(db: DatabaseSync, resolved: string, hooks: FilesystemHooks): void {
  db.exec(`${OBJECTS_DDL}; ${META_DDL};`);
  hooks.duringInit?.();
  const insert = db.prepare('INSERT INTO meta (root_id, root_path, schema) VALUES (?, ?, ?)');
  insert.run(randomBytes(16).toString('hex'), resolved, SCHEMA);
}

// The store's exact schema (1 or 2), its one meta row of that schema, and its own root; its root id.
function checkedStore(db: DatabaseSync, database: string, resolved: string): string {
  const found = schemaEntries(db);
  const schema = schemaOfEntries(found);
  if (schema === null) {
    const names = found.map((e) => `${e.type} ${e.name}`).join(', ') || 'empty';
    const message =
      `${database} is an SQLite database with an unknown schema (${names}); ` +
      'only an exact Foliwake filesystem store is opened';
    throw new FilesystemStoreError('unknown_schema', message);
  }
  const meta = db.prepare('SELECT root_id, root_path, schema FROM meta').all() as MetaRow[];
  const row = meta[0];
  if (meta.length !== 1 || !row || row.schema !== schema) {
    throw new FilesystemStoreError('unknown_schema', `${database} has an unknown store schema`);
  }
  if (row.root_path !== resolved) {
    const message =
      `${database} belongs to the store at ${row.root_path}, not ${resolved}: ` +
      'a store linked or copied from another root is refused, and moving a store is not supported';
    throw new FilesystemStoreError('root_mismatch', message);
  }
  return row.root_id;
}

type MetaRow = { root_id: string; root_path: string; schema: number };
