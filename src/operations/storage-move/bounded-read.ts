// Reads that never hold more than they were allowed: a body is loaded only when it has at most `maxBytes`;
// a larger object answers its size and nothing else, so the caller can reserve more and read again. A size
// asked beforehand cannot promise this (the object may change before the read); the read itself is bounded.
//
// The bound is the store package's one bounded read (readBounded): on S3 and R2 a ranged GET of the first
// `maxBytes` bytes whose declared size is checked before its body is read; on a local bucket one SQL
// selection that returns the bytes only within the bound. Each read has a deadline over the whole request,
// its body included: a store that sends headers and then stalls fails the read (StoreError 'unavailable', which
// the transfer tries again) and releases what it held. A move also needs each body's version token, to
// replace a ref only at the version it compared: an answer without one is refused.
import { type BoundedReadResult, readBounded } from '@foliwake/versioned-repository/store';

import { bucketAdmin } from '../../store/bucket-admin.js';
import { StoreError } from '../../store/errors.js';
import { openStore } from '../../store/open.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Store, StoreToken } from '../../store/types.js';
import { type CatalogKeys, guardedPlace } from './protected-keys.js';
import type { Place } from './records.js';

export type BoundedRead =
  | { status: 'ok'; body: Buffer; token: StoreToken; contentType: string | null }
  | { status: 'missing' }
  | { status: 'larger'; size: number };

/** A store that can also read an object only when it is small enough. */
export interface BoundedStore extends Store {
  readWithin(key: string, maxBytes: number): Promise<BoundedRead>;
}

/**
 * The place a site's store configuration names: bounded reads, the store port, the bucket admin; the keys of its media
 * catalog are out of reach unless a run copies them (./protected-keys.ts).
 */
export function placeOf(config: S3StoreOptions, catalogKeys: CatalogKeys = 'hidden'): Place {
  const store = openStore(config);
  const deadlineMs = config.timeoutMs ?? READ_DEADLINE_MS;
  const readWithin = (key: string, maxBytes: number) =>
    withDeadline(deadlineMs, async (signal) => asMoveRead(key, await readBounded(store, key, maxBytes, { signal })));
  return guardedPlace({ store: { ...store, readWithin }, admin: bucketAdmin(config) }, catalogKeys);
}

/** How long one bounded read may take, its body included, unless the store's configuration names a timeout. */
const READ_DEADLINE_MS = 30_000;

/**
 * Runs `read` with a signal that aborts after `ms`. The timer keeps the process alive while the read waits (a
 * stalled body may hold nothing else that does), and is cleared when the read ends.
 */
async function withDeadline<T>(ms: number, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ms);
  try {
    return await read(deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** The store package's answer in a move's terms: `larger` for too large, and a token always. */
function asMoveRead(key: string, got: BoundedReadResult): BoundedRead {
  if (got.status === 'too_large') return { status: 'larger', size: got.size };
  if (got.status === 'missing') return got;
  if (got.token === null) throw new StoreError('unsupported', `get ${key}: the service sent no ETag`);
  return { ...got, token: got.token };
}
