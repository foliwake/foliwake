// One bounded read for every store: an object's bytes only when it has at most `maxBytes`, its size first.
// The ceiling is the caller's, per read. The outcomes are values: the bytes, `missing`, or `too_large` with the
// object's size; nothing is ever cut short. A store failure throws StoreError, as its other reads do.
//
// How each store knows the size before the bytes:
// - a store with its own `readBounded` answers it: the filesystem store (one SQL selection returns the BLOB only
//   when its length is within the ceiling; a streamed object's chunks only at the lengths its size gives them)
//   and the memory store (the held buffer's length, checked before it is copied);
// - any other store with `getStream` (S3 and R2, a broker's store) is asked for the first `maxBytes` bytes as a
//   range; the size it declares (Content-Range or Content-Length, else a HEAD) is checked before the body is
//   read, and an oversize body is cancelled unread; the caller's deadline goes with the request;
// - a store with neither cannot bound a read: StoreError('unsupported').
//
// The bytes that arrive are counted (bounded-body.ts). A stream that holds more or fewer bytes than its store
// declared is StoreError('integrity'). A failure while the body arrives (a reset connection), or a read past
// the deadline its caller gave, is StoreError('unavailable').
import { type OpenedStream, bodyOf, deadlinePassed, dropStream, openedBefore } from './bounded-body.js';
import { StoreError } from './errors.js';
import type { BoundedReadResult, Store } from './types.js';

export type { BoundedReadResult } from './types.js';

/** What a bounded read needs of a store: its own bounded read, or else a stream. */
export type BoundedReads = Pick<Store, 'getStream' | 'readBounded'>;

export interface BoundedReadOptions {
  /** Ends the read, its body included, when it aborts: StoreError('unavailable'), the stream cancelled. */
  signal?: AbortSignal;
}

const MISSING: BoundedReadResult = { status: 'missing' };

export const tooLarge = (size: number): BoundedReadResult => ({ status: 'too_large', size });

/**
 * Reads `key` within `maxBytes` (a finite number of bytes, 0 included). A wrapper around a store (a key
 * prefix, a local bucket) must pass `readBounded` on: without it the read falls back to `getStream`, which a
 * filesystem store answers by loading the whole row.
 */
export async function readBounded(
  store: BoundedReads,
  key: string,
  maxBytes: number,
  { signal }: BoundedReadOptions = {},
): Promise<BoundedReadResult> {
  checkCeiling(key, maxBytes);
  if (signal?.aborted) throw deadlinePassed(key);
  if (store.readBounded) return store.readBounded(key, maxBytes);
  if (!store.getStream) throw new StoreError('unsupported', `read ${key}: this store cannot bound a read`);
  return readStreamWithin({ store, key, maxBytes, signal }, maxBytes >= 1);
}

/** One bounded read through a stream. */
interface StreamRead {
  store: BoundedReads;
  key: string;
  maxBytes: number;
  signal: AbortSignal | undefined;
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
 * unsatisfiable, and a part may come without a token: both are read again without the range, under the same
 * bound and deadline. A whole answer (no Content-Range) is kept as it is, token or not: a store that never
 * ranges (the Worker's broker adapter) would only send the same answer again.
 */
async function readStreamWithin(read: StreamRead, ranged: boolean): Promise<BoundedReadResult> {
  const { store, key, maxBytes, signal } = read;
  const getStream = store.getStream as NonNullable<Store['getStream']>;
  const options = ranged ? { range: rangeWithin(maxBytes), signal } : { signal };
  const opening = getStream.call(store, key, options);
  const opened = await openedBefore(key, opening, signal);
  if (opened.status === 'missing') return MISSING;
  if (opened.status === 'unsatisfiable') return unranged(read, ranged);
  const size = wholeSizeOf(key, opened);
  if (size > maxBytes) return refuse(opened, size);
  if (size !== opened.size) refuseDamaged(key, opened, `a part of an object of ${size} bytes`);
  const body = await bodyOf(key, opened, signal);
  if (isTokenlessPart(opened, ranged)) return readStreamWithin(read, false);
  return { status: 'ok', body, token: opened.token, contentType: opened.contentType };
}

/** A part answered without a token: read whole once more, for the token. */
const isTokenlessPart = (opened: OpenedStream, ranged: boolean): boolean =>
  ranged && opened.token === null && opened.contentRange !== null;

/** A ranged read answered as unsatisfiable (an empty object) is read again without the range; once only. */
function unranged(read: StreamRead, ranged: boolean): Promise<BoundedReadResult> {
  if (!ranged) throw new StoreError('unavailable', `read ${read.key}: the store refused a read without a range`);
  return readStreamWithin(read, false);
}

/** The object's whole size: a part's total from its Content-Range, else what the stream holds. */
function wholeSizeOf(key: string, opened: OpenedStream): number {
  if (opened.contentRange === null) return opened.size;
  const total = /\/(\d+)$/.exec(opened.contentRange);
  if (total) return Number(total[1]);
  dropStream(opened);
  throw new StoreError('unavailable', `read ${key}: the store's Content-Range names no size`);
}

/** Too large: the stream is cancelled, and the answer does not wait for the cancellation to end. */
function refuse(opened: OpenedStream, size: number): BoundedReadResult {
  dropStream(opened);
  return tooLarge(size);
}

/** A part smaller than the object although the whole object was within the range: never taken as whole. */
function refuseDamaged(key: string, opened: OpenedStream, what: string): never {
  dropStream(opened);
  throw new StoreError('integrity', `read ${key}: the store sent ${what}`);
}
