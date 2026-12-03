// Object writes of one operation, moved from index.ts: the W2 write receipts of the release records an
// operation stored itself, and the bound on object requests in flight in one phase.
import type { ImmutableWrite } from '@foliwake/versioned-repository/foliwake-records';

import type { PublishIntent } from './db.js';
import { objectConcurrencyOf } from './object-copy.js';
import type { OperationId } from './records.js';
import { forEachBounded as forEachBoundedOf } from '../shared/bounded.js';

export function writeReceipts() {
  // W2 write receipts: the exact bytes of release records this operation itself stored with a
  // successful create-only upload (created, or found existing and SHA-256-equal — putImmutable),
  // by operation. writeProvenance() binds its digests to them instead of reading them back: the
  // same proof the read-back gave (the key holds exactly these bytes). Never across operations;
  // a recovering process has none and reads back as before.
  const receipts = new Map<OperationId, Map<string, Buffer>>();
  // `write` is one of the package's immutable-write helpers (foliwake-records/writes.ts).
  async function upload(write: Promise<ImmutableWrite>, receiptFor: PublishIntent | null = null): Promise<void> {
    const { key, bytes } = await write;
    if (receiptFor) {
      const own = receipts.get(receiptFor.operation_id) ?? new Map<string, Buffer>();
      own.set(key, bytes);
      receipts.set(receiptFor.operation_id, own);
    }
  }

  return { receipts, upload };
}

export function boundedUploads(objectConcurrency: number | undefined) {
  //
  // The upload session (deduplication, read first) is src/publish/upload-session.ts. Independent
  // object operations of one phase run at most OBJECT_CONCURRENCY at a time; the phase ends only
  // when all of them settled, and its first failure is then thrown, so no record or reference is
  // written after a failed upload.

  /**
   * At most this many object requests of one phase in flight (objectConcurrency, FOLIWAKE_STORE_CONCURRENCY; default
   * 16).
   */
  const OBJECT_CONCURRENCY = objectConcurrencyOf(objectConcurrency);

  async function forEachBounded<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
    await forEachBoundedOf(items, OBJECT_CONCURRENCY, (item) => fn(item));
  }

  return { forEachBounded };
}
