// The rows of the filesystem store's objects table (filesystem.ts), as its reads see them: one row by key, its
// facts, its own bytes checked against their SHA-256, and the streamed body an empty row stands for.
import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';

import { StoreError } from './errors.js';
import type { ChunkTables } from './filesystem-chunks.js';

export type Row = Record<string, unknown>;

/** The SQLite error's message, for a StoreError's text. */
export function sqliteMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function selectRow(statement: StatementSync, op: string, key: string): Row | undefined {
  try {
    return statement.get(key) as Row | undefined;
  } catch (error) {
    throw new StoreError('unavailable', `${op} ${key} failed (${sqliteMessage(error)})`, { cause: error });
  }
}

/** The row's own facts: its version token and content type. */
export const factsOfRow = (row: Row) => ({
  token: row.token as string,
  contentType: (row.content_type as string | null) ?? null,
});

/** The streamed body a row stands for (filesystem-chunks.ts); a row without one is an integrity failure. */
export function streamedBodyOf(chunks: ChunkTables, key: string) {
  const body = chunks.streamedBody(key);
  if (!body) throw new StoreError('integrity', `${key}: its row stands for a streamed body that is not recorded`);
  // Every read takes its size from here: a damaged one is never passed on (a stream, a HEAD, Content-Length).
  const isSize = Number.isSafeInteger(body.size) && body.size >= 0;
  if (!isSize) throw new StoreError('integrity', `${key}: the recorded size of its streamed body is not a size`);
  return body;
}

/** A row's own bytes, checked against its recorded SHA-256. */
export function checkedBytes(row: Row, key: string): Buffer {
  const body = Buffer.from(row.bytes as Uint8Array); // BLOB column: node:sqlite returns a Uint8Array
  if (createHash('sha256').update(body).digest('hex') !== row.sha256) {
    throw new StoreError('integrity', `${key}: stored bytes do not match their recorded SHA-256`);
  }
  return body;
}
