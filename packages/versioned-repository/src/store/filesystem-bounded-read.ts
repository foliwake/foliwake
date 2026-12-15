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
//   database), the size is checked before any chunk is read, and every chunk is checked against its own
//   size and SHA-256 and the whole against the object's SHA-256 (wholeOfChunks).
//
// Counters (instrumentation.ts) say what a read did: `store.filesystem.bounded.selects` (bounded statements
// run), `store.filesystem.bounded.inline-bytes` and `store.filesystem.bounded.chunk-bytes` (bytes
// materialized), `store.filesystem.bounded.refused` (reads refused as too large).
import type { StatementSync } from 'node:sqlite';

import { count } from '../instrumentation.js';
import { type BoundedReadResult, tooLarge } from './bounded-read.js';
import { StoreError } from './errors.js';
import { wholeOfChunks } from './filesystem-chunk-stream.js';
import { type ChunkTables, isStreamedRow } from './filesystem-chunks.js';
import { type Row, checkedBytes, factsOfRow, sqliteMessage, streamedBodyOf } from './filesystem-rows.js';

/** The row's length always; its BLOB only when the length is within the ceiling (the first parameter). */
export const BOUNDED_SQL =
  'SELECT token, content_type, sha256, length(bytes) AS size, ' +
  'CASE WHEN length(bytes) <= ? THEN bytes END AS bytes FROM objects WHERE key = ?';

function selectWithin(select: StatementSync, key: string, maxBytes: number): Row | undefined {
  const row = runSelect(select, key, maxBytes);
  count('store.filesystem.bounded.selects');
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

/** An inline row: refused by its length, or its BLOB checked against its SHA-256. */
function inlineAnswer(row: Row, key: string): BoundedReadResult {
  if (row.bytes === null) return refused(Number(row.size));
  const body = checkedBytes(row, key);
  count('store.filesystem.bounded.inline-bytes', body.byteLength);
  return { status: 'ok', body, ...factsOfRow(row) };
}

/** Inside one read transaction: the row again, then a streamed body's size before any of its chunks. */
function streamedWithin(select: StatementSync, key: string, maxBytes: number, chunks: ChunkTables) {
  const row = selectWithin(select, key, maxBytes);
  if (!row) return { status: 'missing' } satisfies BoundedReadResult;
  if (!isStreamedRow(row)) return inlineAnswer(row, key); // replaced by an inline row meanwhile
  const stored = streamedBodyOf(chunks, key);
  if (stored.size > maxBytes) return refused(stored.size);
  const body = wholeOfChunks(chunks, key, stored, row.sha256 as string);
  count('store.filesystem.bounded.chunk-bytes', body.byteLength);
  return { status: 'ok', body, ...factsOfRow(row) } satisfies BoundedReadResult;
}

/** readBounded(): the object of `key` within `maxBytes`, by its shape. */
export function readObjectWithin(
  select: StatementSync,
  key: string,
  maxBytes: number,
  chunks: ChunkTables,
): BoundedReadResult {
  const row = selectWithin(select, key, maxBytes);
  if (!row) return { status: 'missing' };
  if (!isStreamedRow(row)) return inlineAnswer(row, key);
  return chunks.snapshot(() => streamedWithin(select, key, maxBytes, chunks));
}
