// Streamed objects of the filesystem store (filesystem.ts putStreamCreateOnly; streaming put contract,
// file-layer §6.2). node:sqlite reads and writes a BLOB only whole, so a body larger than one chunk is kept as
// numbered chunks, each with its own SHA-256, and read back one chunk at a time.
//
// Schema 2 adds two tables to schema 1, the first time a store takes such a body (an older engine then refuses to
// open the store: its schema check is exact):
//   chunks(blob, n, bytes, sha256, written_at)  the chunks of one body, written before it is visible;
//   streamed(key, blob, size)                   which body a streamed object's row stands for.
// The object's row in `objects` keeps an empty `bytes` and the SHA-256 of the whole body: an empty row whose
// SHA-256 is not that of no bytes is a streamed object. It becomes visible in one transaction that writes that row
// and its `streamed` row, only when every chunk of the body is still there; chunks of a body that never became
// visible (a failed or crashed write) are deleted a day later by the next streamed write.
import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { StoreError } from './errors.js';

/** A body up to this size is stored in its object's row, as putCreateOnly stores it. */
export const CHUNK_BYTES = 4 * 1024 * 1024;
/** Chunks of a body that never became visible are deleted after this long. */
export const ABANDONED_CHUNKS_MS = 24 * 60 * 60 * 1000;

export const EMPTY_SHA256 = createHash('sha256').update(new Uint8Array(0)).digest('hex');

export const CHUNKS_DDL =
  'CREATE TABLE chunks (blob TEXT NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL, sha256 TEXT NOT NULL, ' +
  'written_at INTEGER NOT NULL, PRIMARY KEY (blob, n)) STRICT';
export const STREAMED_DDL =
  'CREATE TABLE streamed (key TEXT PRIMARY KEY COLLATE BINARY, blob TEXT NOT NULL, size INTEGER NOT NULL) STRICT';

/** The schema entries schema 2 adds (sqlite_master rows, in its order: type, name). */
export const CHUNK_SCHEMA_ENTRIES = [
  { type: 'index', name: 'sqlite_autoindex_chunks_1', tbl_name: 'chunks', sql: null },
  { type: 'index', name: 'sqlite_autoindex_streamed_1', tbl_name: 'streamed', sql: null },
  { type: 'table', name: 'chunks', tbl_name: 'chunks', sql: CHUNKS_DDL },
  { type: 'table', name: 'streamed', tbl_name: 'streamed', sql: STREAMED_DDL },
];

/** Whether a row of `objects` stands for a streamed body (see the header). */
export function isStreamedRow(row: Record<string, unknown>): boolean {
  const empty = row.size !== undefined ? Number(row.size) === 0 : (row.bytes as Uint8Array).byteLength === 0;
  return empty && row.sha256 !== EMPTY_SHA256;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A streamed object's body: its chunks' id and its size. */
export interface StreamedBody {
  blob: string;
  size: number;
}

/** The statements over the schema 2 tables, prepared once they exist (another process may add them). */
export interface ChunkTables {
  /** Whether the tables exist (checked again until they do). */
  present(): boolean;
  /** Runs `read` in one read transaction: what it reads is of one version of the database. */
  snapshot<T>(read: () => T): T;
  streamedBody(key: string): StreamedBody | null;
  /** Chunk `n` of `blob`, checked against its own SHA-256. */
  chunk(blob: string, n: number, key: string): Buffer;
  /**
   * Chunk `n` of `blob` only when it has exactly `size` bytes: a chunk of any other length is an integrity failure,
   * and its BLOB is never selected. Its SHA-256 is returned, not checked, so that a caller can count the bytes first.
   */
  chunkOfSize(blob: string, n: number, size: number, key: string): { bytes: Buffer; sha256: string };
  insertChunk(blob: string, n: number, bytes: Uint8Array): void;
  insertStreamed(key: string, body: StreamedBody): void;
  /**
   * A putIfMatch replaced a streamed object: its `streamed` row goes; its chunks stay a day for readers that still
   * stream them (written_at restarts), then the sweep deletes them.
   */
  forget(key: string): void;
  /** Whether every chunk of a body of `size` bytes is there, numbered 0…n-1 with the sizes the body needs. */
  isWhole(blob: string, size: number): boolean;
  /** Deletes the chunks of bodies that never became visible and are older than ABANDONED_CHUNKS_MS. */
  sweepAbandoned(now: number): void;
  /** Deletes the chunks of one body that will not become visible. */
  dropBlob(blob: string): void;
}

interface Prepared {
  streamed: StatementSync;
  chunk: StatementSync;
  chunkOfSize: StatementSync;
  insertChunk: StatementSync;
  insertStreamed: StatementSync;
  deleteStreamed: StatementSync;
  dropBlob: StatementSync;
  sweep: StatementSync;
  touchBlob: StatementSync;
  extent: StatementSync;
}

/** A recorded size read as text: its integer when it is one in the safe range, else NaN (a damaged row). */
function recordedSize(text: string | null): number {
  const value = text !== null && /^-?\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(value) ? value : NaN;
}

function prepare(db: DatabaseSync): Prepared {
  return {
    // The size as text: node:sqlite throws on an integer outside JavaScript's safe range (a damaged row).
    streamed: db.prepare('SELECT blob, CAST(size AS TEXT) AS size FROM streamed WHERE key = ?'),
    chunk: db.prepare('SELECT bytes, sha256 FROM chunks WHERE blob = ? AND n = ?'),
    chunkOfSize: db.prepare(
      'SELECT CASE WHEN length(bytes) = ? THEN bytes END AS bytes, sha256 FROM chunks WHERE blob = ? AND n = ?',
    ),
    insertChunk: db.prepare('INSERT INTO chunks (blob, n, bytes, sha256, written_at) VALUES (?, ?, ?, ?, ?)'),
    insertStreamed: db.prepare('INSERT INTO streamed (key, blob, size) VALUES (?, ?, ?)'),
    deleteStreamed: db.prepare('DELETE FROM streamed WHERE key = ?'),
    dropBlob: db.prepare('DELETE FROM chunks WHERE blob = ?'),
    sweep: db.prepare('DELETE FROM chunks WHERE written_at < ? AND blob NOT IN (SELECT blob FROM streamed)'),
    touchBlob: db.prepare('UPDATE chunks SET written_at = ? WHERE blob = ?'),
    extent: db.prepare(
      'SELECT count(*) AS count, max(n) AS last, total(length(bytes)) AS bytes FROM chunks WHERE blob = ?',
    ),
  };
}

function tablesExist(db: DatabaseSync): boolean {
  const found = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('chunks', 'streamed')",
  );
  return Number((found.get() as { n: number }).n) === 2;
}

function selectChunk(statement: StatementSync, blob: string, n: number, key: string) {
  try {
    return statement.get(blob, n) as { bytes: Uint8Array; sha256: string } | undefined;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new StoreError('unavailable', `${key}: reading chunk ${n} failed (${why})`, { cause: error });
  }
}

function readChunk(statement: StatementSync, blob: string, n: number, key: string): Buffer {
  const row = selectChunk(statement, blob, n, key);
  if (!row) throw new StoreError('integrity', `${key}: chunk ${n} of its stored body is missing`);
  const bytes = Buffer.from(row.bytes);
  const isRecorded = sha256Hex(bytes) === row.sha256;
  if (!isRecorded) throw new StoreError('integrity', `${key}: chunk ${n} does not match its recorded SHA-256`);
  return bytes;
}

type SizedChunkRow = { bytes: Uint8Array | null; sha256: string } | undefined;

function readChunkOfSize(statement: StatementSync, blob: string, n: number, size: number, key: string) {
  let row: SizedChunkRow;
  try {
    row = statement.get(size, blob, n) as SizedChunkRow;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new StoreError('unavailable', `${key}: reading chunk ${n} failed (${why})`, { cause: error });
  }
  if (!row) throw new StoreError('integrity', `${key}: chunk ${n} of its stored body is missing`);
  if (row.bytes === null)
    throw new StoreError('integrity', `${key}: chunk ${n} is not the ${size} bytes its body needs`);
  const bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
  return { bytes, sha256: row.sha256 };
}

/** Runs `read` in one read transaction; ending it never hides the error `read` threw. */
export function inReadTransaction<T>(db: DatabaseSync, read: () => T): T {
  db.exec('BEGIN');
  let result: T;
  try {
    result = read();
  } catch (error) {
    endQuietly(db);
    throw error;
  }
  db.exec('COMMIT');
  return result;
}

function endQuietly(db: DatabaseSync): void {
  try {
    db.exec('COMMIT');
  } catch {
    // SQLite already ended it.
  }
}

interface Extent {
  count: number;
  last: number | null;
  bytes: number;
}

// A body of `size` bytes is ceil(size / CHUNK_BYTES) chunks numbered from 0, each full but the last.
function isWholeExtent(extent: Extent, size: number): boolean {
  const count = Math.ceil(size / CHUNK_BYTES);
  return Number(extent.count) === count && Number(extent.last) === count - 1 && Number(extent.bytes) === size;
}

/** The schema 2 statements of `db`, prepared lazily. */
export function chunkTables(db: DatabaseSync): ChunkTables {
  let prepared: Prepared | null = null;
  const use = (): Prepared => {
    prepared ??= tablesExist(db) ? prepare(db) : null;
    if (!prepared) throw new StoreError('integrity', 'a streamed object was found, but the store has no chunk tables');
    return prepared;
  };
  return {
    present: () => prepared !== null || tablesExist(db),
    snapshot: (read) => inReadTransaction(db, read),
    streamedBody(key) {
      const row = use().streamed.get(key) as { blob: string; size: string | null } | undefined;
      return row ? { blob: row.blob, size: recordedSize(row.size) } : null;
    },
    chunk: (blob, n, key) => readChunk(use().chunk, blob, n, key),
    chunkOfSize: (blob, n, size, key) => readChunkOfSize(use().chunkOfSize, blob, n, size, key),
    insertChunk: (blob, n, bytes) =>
      void use().insertChunk.run(blob, n, Buffer.from(bytes), sha256Hex(bytes), Date.now()),
    insertStreamed: (key, { blob, size }) => void use().insertStreamed.run(key, blob, size),
    forget(key) {
      if (!this.present()) return;
      const body = this.streamedBody(key);
      if (!body) return;
      use().deleteStreamed.run(key);
      use().touchBlob.run(Date.now(), body.blob);
    },
    isWhole: (blob, size) => isWholeExtent(use().extent.get(blob) as unknown as Extent, size),
    sweepAbandoned: (now) => void use().sweep.run(now - ABANDONED_CHUNKS_MS),
    dropBlob: (blob) => void use().dropBlob.run(blob),
  };
}

/** The chunk numbers a byte range [start, end] of a chunked body touches. */
export function chunksOf(start: number, end: number): { first: number; last: number } {
  return { first: Math.floor(start / CHUNK_BYTES), last: Math.floor(end / CHUNK_BYTES) };
}
