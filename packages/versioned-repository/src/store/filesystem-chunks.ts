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
// and its `streamed` row; chunks of a body that never became visible (a failed or crashed write) are deleted a day
// later by the next streamed write.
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
  streamedBody(key: string): StreamedBody | null;
  /** Chunk `n` of `blob`, checked against its own SHA-256. */
  chunk(blob: string, n: number, key: string): Buffer;
  insertChunk(blob: string, n: number, bytes: Uint8Array): void;
  insertStreamed(key: string, body: StreamedBody): void;
  /** Deletes a body's chunks and its `streamed` row (a putIfMatch over a streamed object). */
  forget(key: string): void;
  /** Deletes the chunks of bodies that never became visible and are older than ABANDONED_CHUNKS_MS. */
  sweepAbandoned(now: number): void;
  /** Deletes the chunks of one body that will not become visible. */
  dropBlob(blob: string): void;
}

interface Prepared {
  streamed: StatementSync;
  chunk: StatementSync;
  insertChunk: StatementSync;
  insertStreamed: StatementSync;
  deleteStreamed: StatementSync;
  dropBlob: StatementSync;
  sweep: StatementSync;
}

function prepare(db: DatabaseSync): Prepared {
  return {
    streamed: db.prepare('SELECT blob, size FROM streamed WHERE key = ?'),
    chunk: db.prepare('SELECT bytes, sha256 FROM chunks WHERE blob = ? AND n = ?'),
    insertChunk: db.prepare('INSERT INTO chunks (blob, n, bytes, sha256, written_at) VALUES (?, ?, ?, ?, ?)'),
    insertStreamed: db.prepare('INSERT INTO streamed (key, blob, size) VALUES (?, ?, ?)'),
    deleteStreamed: db.prepare('DELETE FROM streamed WHERE key = ?'),
    dropBlob: db.prepare('DELETE FROM chunks WHERE blob = ?'),
    sweep: db.prepare('DELETE FROM chunks WHERE written_at < ? AND blob NOT IN (SELECT blob FROM streamed)'),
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
  if (sha256Hex(bytes) !== row.sha256)
    throw new StoreError('integrity', `${key}: chunk ${n} does not match its recorded SHA-256`);
  return bytes;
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
    streamedBody(key) {
      const row = use().streamed.get(key) as { blob: string; size: number } | undefined;
      return row ? { blob: row.blob, size: Number(row.size) } : null;
    },
    chunk: (blob, n, key) => readChunk(use().chunk, blob, n, key),
    insertChunk: (blob, n, bytes) =>
      void use().insertChunk.run(blob, n, Buffer.from(bytes), sha256Hex(bytes), Date.now()),
    insertStreamed: (key, { blob, size }) => void use().insertStreamed.run(key, blob, size),
    forget(key) {
      if (!this.present()) return;
      const body = this.streamedBody(key);
      if (!body) return;
      use().deleteStreamed.run(key);
      use().dropBlob.run(body.blob);
    },
    sweepAbandoned: (now) => void use().sweep.run(now - ABANDONED_CHUNKS_MS),
    dropBlob: (blob) => void use().dropBlob.run(blob),
  };
}

/** The chunk numbers a byte range [start, end] of a chunked body touches. */
export function chunksOf(start: number, end: number): { first: number; last: number } {
  return { first: Math.floor(start / CHUNK_BYTES), last: Math.floor(end / CHUNK_BYTES) };
}
