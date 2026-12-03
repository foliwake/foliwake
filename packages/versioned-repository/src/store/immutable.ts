// Create-only upload of an immutable object (releases contract §2, C7).
// A key that already exists is fine only if it holds the same bytes; an
// ambiguous create is retried once and then resolved by reading back
// (without the bytes when the store's ETag proves them: ./stored-bytes.ts).
import { type Digest, digestBytes } from '../canonical.js';
import { count } from '../instrumentation.js';
import { invalidateStoreCapabilities } from './capability-cache.js';
import { StoreError } from './errors.js';
import { reportStoreIntegrityFailure } from './integrity-events.js';
import { checkStoredBytes, rememberContentEtag } from './stored-bytes.js';
import type { PutCreateOnlyResult, Store } from './types.js';

export async function putImmutable(store: Store, key: string, bytes: Uint8Array, contentType?: string): Promise<{ key: string; digest: Digest; created: boolean }> {
  const expected = digestBytes(bytes);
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
    rememberContentEtag(expected, bytes); // a later check of these bytes (another key, a later operation) needs no read of them
    return { key, digest: expected, created: true };
  }
  // Opt-in timings: an existing immutable object is reused after a read-back.
  count('upload.reused');
  count('upload.reused.bytes', bytes.byteLength);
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
