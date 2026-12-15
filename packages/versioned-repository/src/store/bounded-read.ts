// One bounded read for every store: an object's bytes only when it has at most `maxBytes`, its size first.
// The ceiling is the caller's, per read. The outcomes are values: the bytes, `missing`, or `too_large` with the
// object's size; nothing is ever cut short. A store failure throws StoreError, as its other reads do.
//
// How each store knows the size before the bytes:
// - a store with its own `readBounded` (the filesystem store: one SQL selection that returns the BLOB only
//   when its length is within the ceiling) answers it;
// - any other store with `getStream` (S3 and R2, the memory store, a broker's store) is asked for the first
//   `maxBytes` bytes as a range; the size it declares (Content-Range or Content-Length, else a HEAD) is
//   checked before the body is read, and an oversize body is cancelled unread;
// - a store with neither cannot bound a read: StoreError('unsupported').
//
// The bytes that arrive are counted. A stream that holds more or fewer bytes than its store declared is
// StoreError('integrity'). A failure while the body arrives (a reset connection) is StoreError('unavailable').
import { StoreError } from './errors.js';
import type { BoundedReadResult, Store, StreamResult } from './types.js';

export type { BoundedReadResult } from './types.js';

/** What a bounded read needs of a store: its own bounded read, or else a stream. */
export type BoundedReads = Pick<Store, 'getStream' | 'readBounded'>;
type OpenedStream = Extract<StreamResult, { status: 'ok' }>;

const MISSING: BoundedReadResult = { status: 'missing' };

export const tooLarge = (size: number): BoundedReadResult => ({ status: 'too_large', size });

/**
 * Reads `key` within `maxBytes` (a finite number of bytes, 0 included). A wrapper around a store (a key
 * prefix, a local bucket) must pass `readBounded` on: without it the read falls back to `getStream`, which a
 * filesystem store answers by loading the whole row.
 */
export async function readBounded(store: BoundedReads, key: string, maxBytes: number): Promise<BoundedReadResult> {
  checkCeiling(key, maxBytes);
  if (store.readBounded) return store.readBounded(key, maxBytes);
  if (!store.getStream) throw new StoreError('unsupported', `read ${key}: this store cannot bound a read`);
  return readStreamWithin(store, key, maxBytes);
}

function checkCeiling(key: string, maxBytes: number): void {
  const isCeiling = Number.isFinite(maxBytes) && maxBytes >= 0;
  if (!isCeiling) throw new TypeError(`read ${key}: the ceiling must be a finite number of bytes, not ${maxBytes}`);
}

/** The range that asks for at most `maxBytes` bytes; none for 0 bytes (no range can ask for none). */
const rangeWithin = (maxBytes: number): string | undefined =>
  maxBytes >= 1 ? `bytes=0-${Math.floor(maxBytes) - 1}` : undefined;

/**
 * Through `getStream`, ranged while the ceiling allows a byte. An empty object answers a range as
 * unsatisfiable, and a ranged answer may come without a token: both are read again without the range,
 * under the same bound.
 */
async function readStreamWithin(
  store: BoundedReads,
  key: string,
  maxBytes: number,
  ranged = maxBytes >= 1,
): Promise<BoundedReadResult> {
  const getStream = store.getStream as NonNullable<Store['getStream']>;
  const opened = await getStream.call(store, key, ranged ? { range: rangeWithin(maxBytes) } : {});
  if (opened.status === 'missing') return MISSING;
  if (opened.status === 'unsatisfiable') return unranged(store, key, maxBytes, ranged);
  const size = wholeSizeOf(key, opened);
  if (size > maxBytes) return refuse(key, opened, size);
  if (size !== opened.size) return refuseDamaged(key, opened, `a part of an object of ${size} bytes`);
  const body = await bodyOf(key, opened);
  if (opened.token === null && ranged) return readStreamWithin(store, key, maxBytes, false);
  return { status: 'ok', body, token: opened.token, contentType: opened.contentType };
}

/** A ranged read answered as unsatisfiable (an empty object) is read again without the range; once only. */
function unranged(store: BoundedReads, key: string, maxBytes: number, ranged: boolean) {
  if (!ranged) throw new StoreError('unavailable', `read ${key}: the store refused a read without a range`);
  return readStreamWithin(store, key, maxBytes, false);
}

/** The object's whole size: a part's total from its Content-Range, else what the stream holds. */
function wholeSizeOf(key: string, opened: OpenedStream): number {
  if (opened.contentRange === null) return opened.size;
  const total = /\/(\d+)$/.exec(opened.contentRange);
  if (total) return Number(total[1]);
  void opened.stream.cancel().catch(() => {});
  throw new StoreError('unavailable', `read ${key}: the store's Content-Range names no size`);
}

async function refuse(key: string, opened: OpenedStream, size: number): Promise<BoundedReadResult> {
  try {
    await opened.stream.cancel();
  } catch (error) {
    throw passing(key, error);
  }
  return tooLarge(size);
}

/** A part smaller than the object although the whole object was within the range: never taken as whole. */
async function refuseDamaged(key: string, opened: OpenedStream, what: string): Promise<never> {
  await opened.stream.cancel().catch(() => {});
  throw new StoreError('integrity', `read ${key}: the store sent ${what}`);
}

/** A failure while the body arrives may pass; a StoreError of the store itself is kept as it is. */
const passing = (key: string, cause: unknown): StoreError =>
  cause instanceof StoreError ? cause : new StoreError('unavailable', `read ${key}: the body failed`, { cause });

/** Exactly the bytes the stream declared; more or fewer is a damaged object. */
async function bodyOf(key: string, opened: OpenedStream): Promise<Buffer> {
  const body = await bytesUpTo(key, opened.stream, opened.size);
  if (body === null) throw miscounted(key, `more than the ${opened.size} bytes`);
  if (body.byteLength !== opened.size) throw miscounted(key, `${body.byteLength} of the ${opened.size} bytes`);
  return body;
}

const miscounted = (key: string, what: string): StoreError =>
  new StoreError('integrity', `read ${key}: the store sent ${what} it declared`);

/** The stream's bytes, or null (the stream cancelled) as soon as it holds more than `limit`. */
async function bytesUpTo(key: string, stream: ReadableStream<Uint8Array>, limit: number): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) return await cancelled(reader);
      chunks.push(value);
    }
  } catch (error) {
    throw passing(key, error);
  }
}

async function cancelled(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<null> {
  await reader.cancel();
  return null;
}
