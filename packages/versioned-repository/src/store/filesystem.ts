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
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { StoreError, type StoreErrorKind } from './errors.js';
import { chunkTables } from './filesystem-chunks.js';
import { checkSidecars, privateDatabase, privateFile, privateRoot, sameFile } from './filesystem-files.js';
import { type ReadOnlyFilesystemStore, type ReadOnlyOpening, openReadOnly } from './filesystem-readonly.js';
import { type ReadOp, createReads, sqliteMessage } from './filesystem-reads.js';
import { FilesystemStoreError, initialise } from './filesystem-schema.js';
import { type StreamPutContext, streamPut } from './filesystem-stream-put.js';
import type { HeadResult, PutCreateOnlyResult, PutIfMatchResult, Store, StreamResult } from './types.js';
import type { StreamPutOptions } from './types.js';

export { FilesystemStoreError, type FilesystemStoreProblem } from './filesystem-schema.js';
export type { ReadOnlyFilesystemStore } from './filesystem-readonly.js';

export const DATABASE_FILE = 'foliwake-store.sqlite';
type Op = 'get' | 'head' | 'getStream' | 'putCreateOnly' | 'putStreamCreateOnly' | 'putIfMatch';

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
  getStream(key: string, options?: { range?: string }): Promise<StreamResult>;
  heldByStream(key: string): Promise<number>;
  putStreamCreateOnly(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<PutCreateOnlyResult>;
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


const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Takes one matching injected fault (tests): each takes one, until its `times` are used. */
function takeFaultOf(faults: FilesystemFault[], op: Op, key: string, when: FilesystemFault['when']) {
  const matchesKey = (f: FilesystemFault) =>
    f.key === undefined || (f.key instanceof RegExp ? f.key.test(key) : f.key === key);
  const index = faults.findIndex((f) => (f.op === op || f.op === '*') && f.when === when && matchesKey(f));
  if (index === -1) return null;
  const fault = faults[index] as FilesystemFault; // index found above
  fault.times = (fault.times ?? 1) - 1;
  if (fault.times <= 0) faults.splice(index, 1);
  return fault;
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // No transaction was open (SQLite already rolled it back): nothing to undo.
  }
}

// A read's injected failure (tests), before it is applied.
function throwIfInjected(fault: FilesystemFault | null, op: ReadOp, key: string): void {
  const kind = fault?.kind ?? 'unavailable';
  if (fault) throw new StoreError(kind, `injected ${kind} before ${op} ${key}`);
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
  const chunks = chunkTables(db);
  const selectToken = db.prepare('SELECT token FROM objects WHERE key = ?');
  const insert = db.prepare('INSERT INTO objects (key, token, content_type, bytes, sha256, written_at) VALUES (?, ?, ?, ?, ?, ?)');
  const update = db.prepare('UPDATE objects SET token = ?, content_type = ?, bytes = ?, sha256 = ?, written_at = ? WHERE key = ?');

  const takeFault = (op: Op, key: string, when: FilesystemFault['when']) => takeFaultOf(faults, op, key, when);
  const rollback = () => rollbackQuietly(db);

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

  // `sha256`: of the object, given for a streamed object, whose row keeps no bytes (filesystem-chunks.ts).
  function writeRow(key: string, bytes: Uint8Array, contentType: string, existing: boolean, sha256 = sha256Of(bytes)) {
    const body = Buffer.from(bytes);
    const token = `"fs-${randomBytes(16).toString('hex')}"`;
    if (existing) chunks.forget(key); // a streamed object replaced by bytes in its row
    if (existing) update.run(token, contentType, body, sha256, Date.now(), key);
    else insert.run(key, token, contentType, body, sha256, Date.now());
    return token;
  }

  const streamContext: StreamPutContext = {
    db,
    chunks,
    exists: (key) => selectToken.get(key) !== undefined,
    createOnly: (key, decide) => transaction<PutCreateOnlyResult>('putStreamCreateOnly', key, decide),
    writeRow: (key, bytes, contentType, sha256) => writeRow(key, bytes, contentType, false, sha256),
  };

  return {
    kind: 'filesystem',
    root: resolved,
    rootId,
    createdSchema,
    ...createReads(db, chunks, (op, key) => throwIfInjected(takeFault(op, key, 'before'), op, key)),
    async putCreateOnly(key, bytes, contentType = 'application/octet-stream'): Promise<PutCreateOnlyResult> {
      return transaction<PutCreateOnlyResult>('putCreateOnly', key, () => {
        if (selectToken.get(key)) return { result: { status: 'exists' }, wrote: false };
        return { result: { status: 'created', token: writeRow(key, bytes, contentType, false) }, wrote: true };
      });
    },
    putStreamCreateOnly: (key, body, options) => streamPut(streamContext, key, body, options),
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

/** Opens an existing store read-only (filesystem-readonly.ts): nothing is created, initialised or migrated. */
export function openFilesystemStoreReadOnly(opening: ReadOnlyOpening): ReadOnlyFilesystemStore {
  return openReadOnly(opening, (database) => new DatabaseSync(database, { readOnly: true }));
}
