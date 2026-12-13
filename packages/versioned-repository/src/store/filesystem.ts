// Filesystem store: the Store port on one SQLite database in a private local directory (R3 plan D6).
//
// A LOCAL TESTING BACKEND. It proves nothing about S3 provider semantics or latency. Several
// processes of the same user may share one root; NFS, SMB and other shared volumes are unsupported.
//
// Data model: <root>/foliwake-store.sqlite holds objects(key, token, content_type, bytes, sha256,
// written_at) and meta(root_id, root_path, schema). Every conditional write is one BEGIN IMMEDIATE
// transaction (read the row, decide, write the row with a fresh 128-bit random token), so a stale
// token never matches again, including after A→B→A (stricter than S3, whose ETags can repeat).
// Keys are row keys, byte-exact and case-sensitive, never OS paths.
//
// Trust boundary (accidental misuse and other OS users; not a malicious process of the same user):
//   - the root is resolved with realpath (aliases such as macOS /tmp → /private/tmp are canonical)
//     and must be a directory owned by this user with no group or other permission bits (0700);
//   - the database and each SQLite sidecar (-wal, -shm, -journal) present must be a regular file
//     (lstat: no symlinks) owned by this user, with one link and no group or other bits (0600).
//     A loose file is refused, never "repaired";
//   - a new database is created here with O_CREAT|O_EXCL|O_NOFOLLOW and mode 0600 before SQLite
//     opens it; SQLite creates its sidecars with the database file's permissions;
//   - the database keeps its dev/ino across the open, its schema must match exactly (keys BINARY,
//     STRICT tables, no extra index or trigger), and meta.root_path must equal the resolved root,
//     so a database linked or copied from another store is refused. All of this is checked by
//     reading only: a refused database keeps its bytes and journal mode;
//   - ACLs are not inspected: a root carrying ACL entries is unsupported.
//
// Failure classification: an error before COMMIT rolls back and is StoreError('unavailable') (not
// applied), as is SQLITE_BUSY beyond the busy timeout; any error at or after COMMIT is
// StoreError('ambiguous') and the caller resolves it with a read. The connection stays usable.
// Durability: a process crash loses no committed write (synchronous=FULL, WAL); power-loss
// durability is only what SQLite provides on a local APFS/ext4 volume and is not tested.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { StoreError, type StoreErrorKind } from './errors.js';
import type { GetResult, HeadResult, PutCreateOnlyResult, PutIfMatchResult, Store } from './types.js';

export const DATABASE_FILE = 'foliwake-store.sqlite';
const SIDECARS = ['-wal', '-shm', '-journal'];
const SCHEMA = 1;
// The exact schema. An existing database must match it entry for entry (sqlite_master keeps the
// statement text), so a same-named table with another definition (e.g. COLLATE NOCASE keys, other
// constraints, a non-STRICT table) and any extra index, trigger or view are refused.
const OBJECTS_DDL =
  'CREATE TABLE objects (key TEXT PRIMARY KEY COLLATE BINARY, token TEXT NOT NULL, content_type TEXT, bytes BLOB NOT NULL, sha256 TEXT NOT NULL, written_at INTEGER) STRICT';
const META_DDL = 'CREATE TABLE meta (root_id TEXT NOT NULL, root_path TEXT NOT NULL, schema INTEGER NOT NULL) STRICT';
const SQLITE_STAT_TABLES = new Set(['sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4']);
const EXPECTED_SCHEMA = [
  { type: 'index', name: 'sqlite_autoindex_objects_1', tbl_name: 'objects', sql: null },
  { type: 'table', name: 'meta', tbl_name: 'meta', sql: META_DDL },
  { type: 'table', name: 'objects', tbl_name: 'objects', sql: OBJECTS_DDL },
];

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

type Op = 'get' | 'head' | 'putCreateOnly' | 'putIfMatch';

/**
 * An injected failure (tests): 'before' fails the call before it is applied, 'commit' fails the
 * COMMIT itself (rolled back, reported ambiguous), 'after' loses the response of a committed write.
 */
export interface FilesystemFault {
  op: Op | '*';
  key?: string | RegExp;
  when: 'before' | 'commit' | 'after';
  kind?: StoreErrorKind;
  times?: number;
}

/** Test hooks: called synchronously inside the open transaction, before its COMMIT. */
export interface FilesystemHooks {
  beforeCommit?(op: Op, key: string): void;
  duringInit?(): void;
}

export interface FilesystemStoreOptions {
  /** The store directory; created (0700) when absent. Its parent must exist. */
  root: string;
  faults?: FilesystemFault[];
  /** How long a write waits for another writer's lock before failing as unavailable (ms). */
  busyTimeoutMs?: number;
  hooks?: FilesystemHooks;
}

export interface FilesystemStore extends Store {
  head(key: string): Promise<HeadResult>;
  /** The resolved root (realpath). */
  readonly root: string;
  /** Random identity of this store, created with its schema. */
  readonly rootId: string;
  /** True when this open created the schema (exactly one of several racing first opens). */
  readonly createdSchema: boolean;
  injectFault(fault: FilesystemFault): void;
  clearFaults(): void;
  close(): void;
}

const uid = (): number | null => (typeof process.getuid === 'function' ? process.getuid() : null);

function privateRoot(root: string): string {
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const resolved = realpathSync(root);
  const stats = statSync(resolved);
  if (!stats.isDirectory()) throw new FilesystemStoreError('root_not_directory', `Store root ${resolved} is not a directory`);
  if (uid() !== null && stats.uid !== uid()) throw new FilesystemStoreError('foreign_owner', `Store root ${resolved} is owned by uid ${stats.uid}, not by this user`);
  if ((stats.mode & 0o077) !== 0) {
    throw new FilesystemStoreError('root_not_private', `Store root ${resolved} has mode ${(stats.mode & 0o777).toString(8)}; it must be private to its owner (700)`);
  }
  return resolved;
}

/** lstat of a store file that must be private; null when absent. */
function privateFile(file: string): Stats | null {
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stats.isFile()) throw new FilesystemStoreError('not_regular_file', `${file} is not a regular file (a symbolic link or another type)`);
  // No link left: SQLite removed the file (a rollback -journal during a first open) between the lookup and
  // the stat, which APFS can report as nlink 0. Absent, like ENOENT; only extra links (nlink > 1) are refused.
  if (stats.nlink === 0) return null;
  if (uid() !== null && stats.uid !== uid()) throw new FilesystemStoreError('foreign_owner', `${file} is owned by uid ${stats.uid}, not by this user`);
  if (stats.nlink !== 1) throw new FilesystemStoreError('hard_linked', `${file} has ${stats.nlink} links; a store file must have exactly one`);
  if ((stats.mode & 0o077) !== 0) {
    throw new FilesystemStoreError('file_not_private', `${file} has mode ${(stats.mode & 0o777).toString(8)}; it must be private to its owner (600)`);
  }
  return stats;
}

function checkSidecars(database: string): void {
  for (const suffix of SIDECARS) privateFile(database + suffix);
}

/** The database file, created exclusively (0600) when absent; its lstat after the checks. */
function privateDatabase(database: string): Stats {
  const existing = privateFile(database);
  if (existing) return existing;
  try {
    const fd = openSync(database, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    try {
      fchmodSync(fd, 0o600); // exactly 0600 whatever the umask
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // Another process created it first: it is an existing file and every check applies.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stats = privateFile(database);
  if (!stats) throw new FilesystemStoreError('identity_changed', `${database} disappeared while the store was opened`);
  return stats;
}

const sameFile = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

function sqliteMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Opens (and on first use initialises) the filesystem store at `root`. */
export function createFilesystemStore({ root, faults: initialFaults = [], busyTimeoutMs = 5000, hooks = {} }: FilesystemStoreOptions): FilesystemStore {
  if (!root) throw new TypeError('createFilesystemStore: root is required');
  const resolved = privateRoot(path.resolve(root));
  const database = path.join(resolved, DATABASE_FILE);
  checkSidecars(database);
  const before = privateDatabase(database);
  checkSidecars(database);

  const db = new DatabaseSync(database);
  let rootId: string;
  let createdSchema = false;
  try {
    const after = privateFile(database);
    if (!after || !sameFile(before, after)) throw new FilesystemStoreError('identity_changed', `${database} was replaced while the store was opened`);
    // busy_timeout is a connection setting; nothing persistent changes before the schema is
    // checked. SQLite does not always wait on a lock (it can answer SQLITE_BUSY at once while
    // another process initialises the same new file), so the open is retried until the busy timeout.
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    const deadline = Date.now() + Math.max(0, busyTimeoutMs);
    for (;;) {
      try {
        ({ rootId, createdSchema } = initialise(db, database, resolved, hooks));
        break;
      } catch (error) {
        const busy = (error as { errcode?: number }).errcode === 5 || (error instanceof StoreError && error.cause && (error.cause as { errcode?: number }).errcode === 5);
        if (!busy) {
          if ((error as { errcode?: number }).errcode === 26) throw new FilesystemStoreError('not_a_store', `${database} is not an SQLite database`, { cause: error });
          throw error;
        }
        if (Date.now() >= deadline) throw new StoreError('unavailable', `${database}: the store stayed locked by another process while opening (${sqliteMessage(error)})`, { cause: error });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // synchronous 10 ms pause before the next attempt
      }
    }
    checkSidecars(database);
    const reopened = privateFile(database);
    if (!reopened || !sameFile(before, reopened)) throw new FilesystemStoreError('identity_changed', `${database} was replaced while the store was opened`);
  } catch (error) {
    db.close();
    throw error;
  }

  const faults: FilesystemFault[] = initialFaults.map((f) => ({ ...f }));
  const select = db.prepare('SELECT token, content_type, bytes, sha256 FROM objects WHERE key = ?');
  const selectToken = db.prepare('SELECT token FROM objects WHERE key = ?');
  const selectFacts = db.prepare('SELECT length(bytes) AS size, content_type FROM objects WHERE key = ?');
  const insert = db.prepare('INSERT INTO objects (key, token, content_type, bytes, sha256, written_at) VALUES (?, ?, ?, ?, ?, ?)');
  const update = db.prepare('UPDATE objects SET token = ?, content_type = ?, bytes = ?, sha256 = ?, written_at = ? WHERE key = ?');

  function takeFault(op: Op, key: string, when: FilesystemFault['when']): FilesystemFault | null {
    const index = faults.findIndex(
      (f) => (f.op === op || f.op === '*') && f.when === when && (f.key === undefined || (f.key instanceof RegExp ? f.key.test(key) : f.key === key)),
    );
    if (index === -1) return null;
    const fault = faults[index] as FilesystemFault; // index found above
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) faults.splice(index, 1);
    return fault;
  }

  function rollback(): void {
    try {
      db.exec('ROLLBACK');
    } catch {
      // No transaction was open (SQLite already rolled it back): nothing to undo.
    }
  }

  /**
   * One conditional write: BEGIN IMMEDIATE, `decide` reads and (maybe) writes, COMMIT. `decide`
   * returns the result and whether it wrote; a decision without a write commits nothing.
   */
  function transaction<T>(op: Op, key: string, decide: () => { result: T; wrote: boolean }): T {
    const before = takeFault(op, key, 'before');
    if (before) throw new StoreError(before.kind ?? 'unavailable', `injected ${before.kind ?? 'unavailable'} before ${op} ${key}`);
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      rollback();
      throw new StoreError('unavailable', `${op} ${key}: the store is busy or unavailable (${sqliteMessage(error)})`, { cause: error });
    }
    let outcome: { result: T; wrote: boolean };
    try {
      outcome = decide();
      if (!outcome.wrote) {
        rollback();
        return outcome.result;
      }
      hooks.beforeCommit?.(op, key);
    } catch (error) {
      rollback();
      throw new StoreError('unavailable', `${op} ${key} was not applied (${sqliteMessage(error)})`, { cause: error });
    }
    try {
      const failCommit = takeFault(op, key, 'commit');
      if (failCommit) throw new Error(`injected COMMIT failure on ${op} ${key}`);
      db.exec('COMMIT');
    } catch (error) {
      rollback();
      throw new StoreError('ambiguous', `${op} ${key}: the outcome of COMMIT is unknown (${sqliteMessage(error)}); read the key to resolve it`, { cause: error });
    }
    const after = takeFault(op, key, 'after');
    if (after) throw new StoreError(after.kind ?? 'ambiguous', `injected ${after.kind ?? 'ambiguous'} after ${op} ${key} (the write was committed)`);
    return outcome.result;
  }

  function writeRow(key: string, bytes: Uint8Array, contentType: string, existing: boolean): string {
    const body = Buffer.from(bytes);
    const token = `"fs-${randomBytes(16).toString('hex')}"`;
    const sha256 = createHash('sha256').update(body).digest('hex');
    if (existing) update.run(token, contentType, body, sha256, Date.now(), key);
    else insert.run(key, token, contentType, body, sha256, Date.now());
    return token;
  }

  return {
    kind: 'filesystem',
    root: resolved,
    rootId,
    createdSchema,
    async get(key): Promise<GetResult> {
      const fault = takeFault('get', key, 'before');
      if (fault) throw new StoreError(fault.kind ?? 'unavailable', `injected ${fault.kind ?? 'unavailable'} before get ${key}`);
      let row: Record<string, unknown> | undefined;
      try {
        row = select.get(key) as Record<string, unknown> | undefined;
      } catch (error) {
        throw new StoreError('unavailable', `get ${key} failed (${sqliteMessage(error)})`, { cause: error });
      }
      if (!row) return { status: 'missing' };
      const body = Buffer.from(row.bytes as Uint8Array); // BLOB column: node:sqlite returns a Uint8Array
      if (createHash('sha256').update(body).digest('hex') !== row.sha256) throw new StoreError('integrity', `${key}: stored bytes do not match their recorded SHA-256`);
      return { status: 'ok', body, token: row.token as string, contentType: (row.content_type as string | null) ?? null };
    },
    // The size of the row's bytes, by SQLite; they are neither read nor checked against their SHA-256 (get() does).
    async head(key): Promise<HeadResult> {
      const fault = takeFault('head', key, 'before');
      if (fault) {
        const kind = fault.kind ?? 'unavailable';
        throw new StoreError(kind, `injected ${kind} before head ${key}`);
      }
      let row: Record<string, unknown> | undefined;
      try {
        row = selectFacts.get(key) as Record<string, unknown> | undefined;
      } catch (error) {
        throw new StoreError('unavailable', `head ${key} failed (${sqliteMessage(error)})`, { cause: error });
      }
      if (!row) return { status: 'missing' };
      return { status: 'ok', size: Number(row.size), contentType: (row.content_type as string | null) ?? null };
    },
    async putCreateOnly(key, bytes, contentType = 'application/octet-stream'): Promise<PutCreateOnlyResult> {
      return transaction<PutCreateOnlyResult>('putCreateOnly', key, () => {
        if (selectToken.get(key)) return { result: { status: 'exists' }, wrote: false };
        return { result: { status: 'created', token: writeRow(key, bytes, contentType, false) }, wrote: true };
      });
    },
    async putIfMatch(key, bytes, token, contentType = 'application/json'): Promise<PutIfMatchResult> {
      return transaction<PutIfMatchResult>('putIfMatch', key, () => {
        const current = selectToken.get(key) as { token: string } | undefined;
        if (!current) return { result: { status: 'missing' }, wrote: false };
        if (current.token !== token) return { result: { status: 'precondition_failed' }, wrote: false };
        return { result: { status: 'ok', token: writeRow(key, bytes, contentType, true) }, wrote: true };
      });
    },
    injectFault(fault) {
      faults.push({ ...fault });
    },
    clearFaults() {
      faults.length = 0;
    },
    close() {
      db.close();
    },
  };
}

/**
 * Checks an existing store, or creates the schema of a new one. Nothing persistent changes before
 * the check: an existing database is only read until it is known to be this store (exact schema,
 * one meta row, the same root), so a refused foreign database keeps its bytes and journal mode.
 * "No schema at all" is the only state treated as uninitialised (a crash during initialisation
 * rolls back to it); it is then switched to WAL and created in one exclusive transaction, which
 * re-checks under the lock. Later opens take no write lock.
 */
function initialise(db: DatabaseSync, database: string, resolved: string, hooks: FilesystemHooks): { rootId: string; createdSchema: boolean } {
  // Every schema object counts, except the statistics tables SQLite itself creates for ANALYZE
  // (exact names, tables only; a user object named like them is not hidden).
  const entries = (): Array<{ type: string; name: string; tbl_name: string; sql: string | null }> =>
    (db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>).filter(
      (e) => !(e.type === 'table' && SQLITE_STAT_TABLES.has(e.name)),
    );
  try {
    let createdSchema = false;
    if (entries().length === 0) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      try {
        db.exec('BEGIN EXCLUSIVE');
      } catch (error) {
        throw new StoreError('unavailable', `${database}: could not lock the new store to initialise it (${sqliteMessage(error)})`, { cause: error });
      }
      try {
        // Another process may have initialised it while this one waited for the lock.
        if (entries().length === 0) {
          db.exec(`${OBJECTS_DDL}; ${META_DDL};`);
          hooks.duringInit?.();
          db.prepare('INSERT INTO meta (root_id, root_path, schema) VALUES (?, ?, ?)').run(randomBytes(16).toString('hex'), resolved, SCHEMA);
          createdSchema = true;
        }
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // No transaction left to roll back.
        }
        throw error;
      }
    }
    const found = entries();
    if (JSON.stringify(found) !== JSON.stringify(EXPECTED_SCHEMA)) {
      throw new FilesystemStoreError(
        'unknown_schema',
        `${database} is an SQLite database with an unknown schema (${found.map((e) => `${e.type} ${e.name}`).join(', ') || 'empty'}); only an exact Foliwake filesystem store is opened`,
      );
    }
    const meta = db.prepare('SELECT root_id, root_path, schema FROM meta').all() as Array<{ root_id: string; root_path: string; schema: number }>;
    const row = meta[0];
    if (meta.length !== 1 || !row || row.schema !== SCHEMA) throw new FilesystemStoreError('unknown_schema', `${database} has an unknown store schema`);
    if (row.root_path !== resolved) {
      throw new FilesystemStoreError(
        'root_mismatch',
        `${database} belongs to the store at ${row.root_path}, not ${resolved}: a store linked or copied from another root is refused, and moving a store is not supported`,
      );
    }
    // This is our store: WAL (already set when it was created) and full synchronous commits.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    return { rootId: row.root_id, createdSchema };
  } catch (error) {
    if (error instanceof FilesystemStoreError || error instanceof StoreError) throw error;
    if ((error as { errcode?: number }).errcode === 26) throw new FilesystemStoreError('not_a_store', `${database} is not an SQLite database`, { cause: error });
    throw error;
  }
}
