// Create-only upload of an immutable object (releases contract §2, C7).
// A key that already exists is fine only if it holds the same bytes; an
// ambiguous create is retried once and then resolved by reading back
// (without the bytes when the store's ETag proves them: ./stored-bytes.ts).
import { type Digest, digestBytes } from '../canonical.js';
import { count } from '../instrumentation.js';
import { invalidateStoreCapabilities } from './capability-cache.js';
import { StoreError } from './errors.js';
import { reportStoreIntegrityFailure } from './integrity-events.js';
import { checkStoredBytes, checkStoredStream, rememberContentEtag } from './stored-bytes.js';
import { declarationOf } from './stream-body.js';
import type { PutCreateOnlyResult, Store, StreamPutOptions } from './types.js';

/** The create-only write of putImmutable alone. An object that `exists` is not looked at: requireSameStored does. */
export async function createImmutable(
  store: Store,
  key: string,
  bytes: Uint8Array,
  contentType?: string,
): Promise<{ digest: Digest; created: boolean }> {
  const digest = digestBytes(bytes);
  let result: PutCreateOnlyResult;
  try {
    result = await store.putCreateOnly(key, bytes, contentType);
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
    result = await store.putCreateOnly(key, bytes, contentType);
  }
  if (result.status === 'created') {
    count('upload.created');
    count('upload.created.bytes', bytes.byteLength);
    // A later check of these bytes (another key, a later operation) needs no read of them.
    rememberContentEtag(digest, bytes);
    return { digest, created: true };
  }
  // Opt-in timings: an existing immutable object is reused after a read-back.
  count('upload.reused');
  count('upload.reused.bytes', bytes.byteLength);
  return { digest, created: false };
}

export async function putImmutable(
  store: Store,
  key: string,
  bytes: Uint8Array,
  contentType?: string,
): Promise<{ key: string; digest: Digest; created: boolean }> {
  const { digest: expected, created } = await createImmutable(store, key, bytes, contentType);
  if (created) return { key, digest: expected, created };
  // The read-back: a conditional read that sends no bytes when the store's ETag proves them (./stored-bytes.ts).
  const { status: existing } = await checkStoredBytes(store, key, expected, rememberContentEtag(expected, bytes));
  if (existing === 'missing') {
    invalidateStoreCapabilities(store); // create-only said "exists" for an unreadable object: semantics broken
    reportStoreIntegrityFailure(store);
    throw new StoreError('unsupported', `Create-only PUT reported "exists" for ${key}, but the object cannot be read`);
  }
  if (existing === 'different') {
    reportStoreIntegrityFailure(store);
    throw new StoreError('integrity', `Immutable key ${key} already holds different bytes`);
  }
  return { key, digest: expected, created: false };
}

/** Opens the body of a streamed write again for each attempt (a stream is read once). */
export type StreamSource = () => ReadableStream<Uint8Array>;

const isThrottled = (error: unknown) => error instanceof StoreError && error.status === 429;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One streamed write, with a new stream each time: a throttled one (429: not applied, as R2 answers concurrent
 * writes) is sent again as the store's own policy says (Store throttleDelay), as the S3 adapter does for bytes; an
 * ambiguous one once more (putImmutable).
 */
async function writeStreamed(store: Store, key: string, open: StreamSource, options: StreamPutOptions) {
  const put = store.putStreamCreateOnly;
  if (!put) throw new TypeError(`putImmutableStream ${key}: the store cannot write from a stream`);
  const budget = { throttled: 0, ambiguous: 1 };
  for (;;) {
    try {
      return await put.call(store, key, open(), options);
    } catch (error) {
      await againAfter(store, error, budget);
    }
  }
}

// Whether a failed streamed write is sent again, and after how long: throws `error` when it is not.
async function againAfter(store: Store, error: unknown, budget: { throttled: number; ambiguous: number }) {
  const delay = isThrottled(error) ? (store.throttleDelay?.(budget.throttled) ?? null) : null;
  if (delay !== null) {
    budget.throttled += 1;
    await pause(delay);
    return;
  }
  const isAmbiguous = error instanceof StoreError && error.kind === 'ambiguous';
  if (!isAmbiguous || budget.ambiguous === 0) throw error;
  budget.ambiguous -= 1;
}

/**
 * putImmutable for a body the caller streams (store.putStreamCreateOnly; file-layer §6.2): `sha256` and `bytes`
 * are what the caller computed of it, and the store holds the body to them. An existing key must hold those bytes,
 * checked without holding them whole (stored-bytes.ts checkStoredStream).
 */
export async function putImmutableStream(
  store: Store,
  key: string,
  open: StreamSource,
  options: StreamPutOptions,
): Promise<{ key: string; digest: Digest; created: boolean }> {
  const declared = declarationOf(options); // the caller may change its options object meanwhile
  const { onWritten } = options;
  const result = await writeStreamed(store, key, open, onWritten ? { ...declared, onWritten } : declared);
  const digest: Digest = `sha256:${declared.sha256}`;
  if (result.status === 'created') {
    count('upload.created');
    count('upload.created.bytes', declared.bytes);
    return { key, digest, created: true };
  }
  count('upload.reused');
  count('upload.reused.bytes', declared.bytes);
  await requireSameStored(store, key, digest);
  return { key, digest, created: false };
}

/**
 * An existing key must hold the bytes its write declared (see putImmutable). They are hashed as the store streams them;
 * `etag` null: always, and never taken from the store's ETag. `signal` ends the read.
 */
export async function requireSameStored(
  store: Store,
  key: string,
  digest: Digest,
  options: { etag?: null; signal?: AbortSignal } = {},
): Promise<void> {
  const { status } = await checkStoredStream(store, key, digest, options.etag, { signal: options.signal });
  if (status === 'missing') {
    invalidateStoreCapabilities(store);
    reportStoreIntegrityFailure(store);
    throw new StoreError('unsupported', `Create-only PUT reported "exists" for ${key}, but the object cannot be read`);
  }
  if (status === 'different') {
    reportStoreIntegrityFailure(store);
    throw new StoreError('integrity', `Immutable key ${key} already holds different bytes`);
  }
}
