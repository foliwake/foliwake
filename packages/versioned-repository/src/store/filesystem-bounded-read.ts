// The filesystem store's bounded read (bounded-read.ts): an object only when it has at most `maxBytes`,
// refused before its bytes are materialized. node:sqlite reads a BLOB only whole, so the bound is in the SQL.
//
// Two shapes of object (filesystem-chunks.ts), each with its own size check:
// - inline: the bytes are in the object's row. One statement returns the row's length and, only when that
//   length is within the ceiling, its BLOB (SQLite answers length() of a BLOB from its header). No second
//   statement can see another version of the row: a row replaced before the statement is read as the new
//   row, under the same bound.
// - streamed: the row is empty and stands for a body kept as chunks. The empty row's length says nothing,
//   so the row, its `streamed` size and the chunks are read in one read transaction (one version of the
//   database), and the size is checked before any chunk is read. Each chunk is selected only at the length
//   the recorded size gives it (SQL again), so a damaged size or chunk never brings more than the ceiling;
//   each is checked against its own SHA-256 and the whole against the object's.
//
// A caller's admission (`admit(size)`, types.ts) needs the size before any byte: the read then runs in one read
// transaction, the size selected first without the BLOB, and the bytes of that same version only once admitted.
//
// Counters (instrumentation.ts) say what a read did: `store.filesystem.bounded.selects` (bounded statements
// run), `store.filesystem.bounded.inline-bytes` and `store.filesystem.bounded.chunk-bytes` (BLOB bytes
// SQLite returned, counted as they are selected, before any check), `store.filesystem.bounded.refused`
// (reads refused as too large).
import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';

import { count } from '../instrumentation.js';
import { deadlinePassed } from './bounded-body.js';
import { type BoundedReadOptions, type BoundedReadResult, admitted, tooLarge } from './bounded-read.js';
import { StoreError } from './errors.js';
import { CHUNK_BYTES, type ChunkTables, type StreamedBody, isStreamedRow } from './filesystem-chunks.js';
import { type Row, checkedBytes, factsOfRow, sqliteMessage, streamedBodyOf } from './filesystem-rows.js';

/** The row's length always; its BLOB only when the length is within the ceiling (the first parameter). */
export const BOUNDED_SQL =
  'SELECT token, content_type, sha256, length(bytes) AS size, ' +
  'CASE WHEN length(bytes) <= ? THEN bytes END AS bytes FROM objects WHERE key = ?';

/** One bounded statement; any BLOB it returns is counted here, as selected, whatever the read does with it. */
function selectWithin(select: StatementSync, key: string, maxBytes: number): Row | undefined {
  const row = runSelect(select, key, maxBytes);
  count('store.filesystem.bounded.selects');
  if (row && row.bytes !== null) count('store.filesystem.bounded.inline-bytes', (row.bytes as Uint8Array).byteLength);
  return row;
}

function runSelect(select: StatementSync, key: string, maxBytes: number): Row | undefined {
  try {
    return select.get(maxBytes, key) as Row | undefined;
  } catch (error) {
    const why = sqliteMessage(error);
    throw new StoreError('unavailable', `readBounded ${key} failed (${why})`, { cause: error });
  }
}

function refused(size: number): BoundedReadResult {
  count('store.filesystem.bounded.refused');
  return tooLarge(size);
}

/** An inline row: refused by its length, or its BLOB (counted as selected) checked against its SHA-256. */
function inlineAnswer(row: Row, key: string): BoundedReadResult {
  if (row.bytes === null) return refused(Number(row.size));
  return { status: 'ok', body: checkedBytes(row, key), ...factsOfRow(row) };
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The length chunk `n` of a body of `size` bytes must have: CHUNK_BYTES, the last one the rest. */
const chunkSize = (size: number, n: number): number => Math.min(CHUNK_BYTES, size - n * CHUNK_BYTES);

/** One chunk, selected only at the length the body needs, counted as selected, checked against its SHA-256. */
function sizedChunk(chunks: ChunkTables, key: string, stored: StreamedBody, n: number): Buffer {
  const chunk = chunks.chunkOfSize(stored.blob, n, chunkSize(stored.size, n), key);
  count('store.filesystem.bounded.chunk-bytes', chunk.bytes.byteLength);
  if (sha256Hex(chunk.bytes) !== chunk.sha256) {
    throw new StoreError('integrity', `${key}: chunk ${n} does not match its recorded SHA-256`);
  }
  return chunk.bytes;
}

/**
 * The chunks of a body of the recorded size, each selected only at its expected length, so that no more than
 * that size is ever selected; the whole is checked against the object's SHA-256.
 */
function chunksWithin(chunks: ChunkTables, key: string, stored: StreamedBody, sha256: string): Buffer {
  const whole = createHash('sha256');
  const parts: Buffer[] = [];
  for (let n = 0; n < Math.ceil(stored.size / CHUNK_BYTES); n++) {
    const chunk = sizedChunk(chunks, key, stored, n);
    whole.update(chunk);
    parts.push(chunk);
  }
  if (whole.digest('hex') !== sha256) {
    throw new StoreError('integrity', `${key}: stored chunks do not match the recorded SHA-256`);
  }
  return Buffer.concat(parts, stored.size);
}

/** Inside one read transaction: the row again, then a streamed body's size before any of its chunks. */
function streamedWithin(select: StatementSync, key: string, maxBytes: number, chunks: ChunkTables) {
  const row = selectWithin(select, key, maxBytes);
  if (!row) return { status: 'missing' } satisfies BoundedReadResult;
  if (!isStreamedRow(row)) return inlineAnswer(row, key); // replaced by an inline row meanwhile
  const stored = streamedBodyOf(chunks, key);
  if (checkedSize(key, stored.size) > maxBytes) return refused(stored.size);
  const body = chunksWithin(chunks, key, stored, row.sha256 as string);
  return { status: 'ok', body, ...factsOfRow(row) } satisfies BoundedReadResult;
}

/** A recorded size, only when it is one: a damaged row's negative or fractional size never reaches admission. */
function checkedSize(key: string, size: number): number {
  if (Number.isSafeInteger(size) && size >= 0) return size;
  throw new StoreError('integrity', `${key}: the recorded size ${size} is not a size`);
}

/** A ceiling no length is within: the statement answers the row's length and never its BLOB. */
const SIZE_ONLY = -1;

/**
 * Inside one read transaction: the object's size without any of its bytes (an inline row's length, a streamed
 * body's recorded size), the caller's admission, and only then the bytes of that same version.
 */
function admittedWithin(
  select: StatementSync,
  key: string,
  maxBytes: number,
  chunks: ChunkTables,
  options: BoundedReadOptions,
) {
  const sized = selectWithin(select, key, SIZE_ONLY);
  if (!sized) return { status: 'missing' } satisfies BoundedReadResult;
  const stored = isStreamedRow(sized) ? streamedBodyOf(chunks, key) : null;
  const size = checkedSize(key, stored ? stored.size : Number(sized.size));
  if (size > maxBytes || !admitted(key, options, size)) return refused(size);
  if (stored === null) return inlineAnswer(selectWithin(select, key, maxBytes) as Row, key);
  const body = chunksWithin(chunks, key, stored, sized.sha256 as string);
  return { status: 'ok', body, ...factsOfRow(sized) } satisfies BoundedReadResult;
}

/** readBounded(): the object of `key` within `maxBytes`, by its shape; admitted by its size when the caller asks. */
export function readObjectWithin(
  select: StatementSync,
  key: string,
  maxBytes: number,
  chunks: ChunkTables,
  options: BoundedReadOptions = {},
): BoundedReadResult {
  if (options.signal?.aborted) throw deadlinePassed(key);
  if (options.admit) return chunks.snapshot(() => admittedWithin(select, key, maxBytes, chunks, options));
  const row = selectWithin(select, key, maxBytes);
  if (!row) return { status: 'missing' };
  if (!isStreamedRow(row)) return inlineAnswer(row, key);
  return chunks.snapshot(() => streamedWithin(select, key, maxBytes, chunks));
}
