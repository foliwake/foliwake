// The reads of the filesystem store (filesystem.ts): one row by key, whole (get, getStream) or its facts only
// (head). A failed SELECT is StoreError('unavailable'); stored bytes that do not match their recorded SHA-256
// are StoreError('integrity'). A streamed object (filesystem-chunks.ts) is read from its chunks: whole by get,
// one chunk at a time by getStream (filesystem-chunk-stream.ts). A bounded read (readBounded) never materializes
// an object over its ceiling (filesystem-bounded-read.ts).
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import type { BoundedReadOptions, BoundedReadResult } from './bounded-read.js';
import { streamFromBytes } from './byte-ranges.js';
import { BOUNDED_SQL, readObjectWithin } from './filesystem-bounded-read.js';
import { streamChunks, wholeOfChunks } from './filesystem-chunk-stream.js';
import { CHUNK_BYTES, type ChunkTables, isStreamedRow } from './filesystem-chunks.js';
import { checkedBytes, factsOfRow, selectRow, streamedBodyOf } from './filesystem-rows.js';
import type { GetResult, HeadResult, StreamResult } from './types.js';

export { sqliteMessage } from './filesystem-rows.js';

/**
 * A streamed object's row and its body, read again in one read transaction (a snapshot), so that both are of one
 * version even while another connection replaces the object (filesystem-chunks.ts forget). Null: gone meanwhile.
 */
function streamedOf(select: StatementSync, op: string, key: string, chunks: ChunkTables) {
  const row = selectRow(select, op, key);
  if (!row) return null;
  if (!isStreamedRow(row)) return { row, body: null };
  return { row, body: { ...streamedBodyOf(chunks, key), sha256: row.sha256 as string } };
}

function readStreamed(select: StatementSync, key: string, chunks: ChunkTables): GetResult {
  const found = streamedOf(select, 'get', key, chunks);
  if (!found) return { status: 'missing' };
  if (!found.body) return readObject(select, key, chunks); // replaced by bytes in its row meanwhile
  const body = wholeOfChunks(chunks, key, found.body, found.body.sha256);
  return { status: 'ok', body, ...factsOfRow(found.row) };
}

/** get(): the row of `key` (SELECT token, content_type, bytes, sha256), its bytes checked against their SHA-256. */
export function readObject(select: StatementSync, key: string, chunks: ChunkTables): GetResult {
  const row = selectRow(select, 'get', key);
  if (!row) return { status: 'missing' };
  if (isStreamedRow(row)) return chunks.snapshot(() => readStreamed(select, key, chunks));
  return { status: 'ok', body: checkedBytes(row, key), ...factsOfRow(row) };
}

/**
 * head(): the size of the row's bytes, by SQLite (SELECT length(bytes) AS size, content_type, sha256), or of its
 * streamed body, and its type. The bytes are neither read nor checked against their SHA-256 (readObject does that).
 */
export function readFacts(selectFacts: StatementSync, key: string, chunks: ChunkTables): HeadResult {
  const row = selectRow(selectFacts, 'head', key);
  if (!row) return { status: 'missing' };
  if (isStreamedRow(row)) return chunks.snapshot(() => streamedFacts(selectFacts, key, chunks));
  return { status: 'ok', size: Number(row.size), contentType: (row.content_type as string | null) ?? null };
}

function streamedFacts(selectFacts: StatementSync, key: string, chunks: ChunkTables): HeadResult {
  const row = selectRow(selectFacts, 'head', key);
  if (!row) return { status: 'missing' };
  const size = isStreamedRow(row) ? streamedBodyOf(chunks, key).size : Number(row.size);
  return { status: 'ok', size, contentType: (row.content_type as string | null) ?? null };
}

/**
 * getStream(): the row read whole and checked as get() checks it, then streamed, or the one range asked for.
 * node:sqlite reads a BLOB only whole, so a range costs a read of the whole object here, and in return its
 * bytes were checked against the object's SHA-256, which a range from a bucket's store never is. A streamed
 * object is read one chunk at a time, each checked against its own SHA-256 (and, read whole, the whole body
 * against the object's).
 */
export function streamObject(
  select: StatementSync,
  key: string,
  range: string | undefined,
  chunks: ChunkTables,
): StreamResult {
  const row = selectRow(select, 'getStream', key);
  if (!row) return { status: 'missing' };
  const found = isStreamedRow(row) ? chunks.snapshot(() => streamedOf(select, 'getStream', key, chunks)) : { row };
  if (!found) return { status: 'missing' };
  if ('body' in found && found.body) return streamChunks(chunks, key, found.body, factsOfRow(found.row), range);
  return streamFromBytes(checkedBytes(found.row, key), factsOfRow(found.row), range);
}

/** heldByStream(): the whole of an object in its row, as node:sqlite reads it only whole; one chunk of a streamed one. */
function heldByStream(selectFacts: StatementSync, key: string): number {
  const row = selectRow(selectFacts, 'heldByStream', key);
  if (!row) return 0;
  return isStreamedRow(row) ? CHUNK_BYTES : Number(row.size);
}

export type ReadOp = 'get' | 'head' | 'getStream';

/**
 * The reads of an open store; `failIfInjected` throws first when a test injected a fault before the read. A
 * bounded read is a get for injected faults.
 */
export function createReads(db: DatabaseSync, chunks: ChunkTables, failIfInjected: (op: ReadOp, key: string) => void) {
  const select = db.prepare('SELECT token, content_type, bytes, sha256 FROM objects WHERE key = ?');
  const selectFacts = db.prepare('SELECT length(bytes) AS size, content_type, sha256 FROM objects WHERE key = ?');
  const selectWithin = db.prepare(BOUNDED_SQL);
  return {
    async get(key: string): Promise<GetResult> {
      failIfInjected('get', key);
      return readObject(select, key, chunks);
    },
    async head(key: string): Promise<HeadResult> {
      failIfInjected('head', key);
      return readFacts(selectFacts, key, chunks);
    },
    async getStream(key: string, { range }: { range?: string } = {}): Promise<StreamResult> {
      failIfInjected('getStream', key);
      return streamObject(select, key, range, chunks);
    },
    async heldByStream(key: string): Promise<number> {
      return heldByStream(selectFacts, key);
    },
    async readBounded(key: string, maxBytes: number, options?: BoundedReadOptions): Promise<BoundedReadResult> {
      failIfInjected('get', key);
      return readObjectWithin(selectWithin, key, maxBytes, chunks, options);
    },
  };
}
