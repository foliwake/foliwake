// Object uploads of one operation (preview-preserve WP3), moved out of the publisher (src/publish/index.ts).
//
// What each skipped request relies on:
// - Deduplication: an object this operation already verified — created by its own
//   create-only PUT, or read back and found to have the SHA-256 the operation needs — is
//   not uploaded or read again for the same key and the same SHA-256 (request-local: the
//   cache dies with the operation; immutable keys are never rewritten or deleted).
// - Read first: a key the release this operation builds on references (`expected`) is read
//   and its bytes' SHA-256 compared with the required digest BEFORE uploading. Equal → the
//   create-only PUT (which would answer "exists") and its read-back are skipped: the proof is
//   the same SHA-256 of the stored bytes the read-back would have computed. Missing or other
//   bytes → the unchanged create-only path (a mismatch still fails as an integrity error).
//   Where the store's strong MD5 ETag proves the bytes, the read sends none of them back
//   (@foliwake/versioned-repository/store stored-bytes.ts).
// - Bounded concurrency is the caller's: it runs independent session calls of one phase at
//   most its object concurrency at a time (src/shared/bounded.ts).
import { checkStoredBytes, knownContentEtag, rememberContentEtag } from '@foliwake/versioned-repository/store';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { digestBytes } from '../shared/canonical.js';
import { count } from '../observability/timings.js';
import type { Store } from '../store/types.js';
import { type CodeReleaseId, type ContentReleaseRecord, type KeyPrefix, codeFileKey, entryObjectKeys } from './records.js';

export interface UploadSession {
  /** Create-only upload of `bytes` to `key` (deduplicated; read first when expected). */
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** True when the stored object at `key` is verified to have SHA-256 `digest` (only keys the session expects are read). */
  verifyExisting(key: string, digest: string): Promise<boolean>;
  /** Whether this operation already verified `key` with `digest`. */
  verified(key: string, digest: string): boolean;
  /** Records a verification made by the caller (it read the bytes and compared their SHA-256). */
  markVerified(key: string, digest: string): void;
}

export function createUploadSession(store: Store, expected: ReadonlySet<string> = new Set()): UploadSession {
  const verifiedKeys = new Map<string, string>(); // key → SHA-256 verified there by this operation
  const inflight = new Map<string, { digest: string; done: Promise<boolean> }>(); // key → its first check/upload
  const once = (key: string, digest: string, run: () => Promise<boolean>): Promise<boolean> => {
    const pending = inflight.get(key);
    if (pending && pending.digest === digest) return pending.done;
    const done = run().then((ok) => {
      if (ok) verifiedKeys.set(key, digest);
      return ok;
    });
    inflight.set(key, { digest, done });
    return done;
  };
  // `bytes`: the bytes to be stored, when the caller holds them (their MD5 lets the store answer
  // without sending them back: @foliwake/versioned-repository/store stored-bytes.ts).
  const readFirst = async (key: string, digest: string, bytes?: Uint8Array): Promise<boolean> => {
    if (!expected.has(key)) return false;
    const etag = bytes === undefined ? knownContentEtag(digest) : rememberContentEtag(digest, bytes);
    const found = await checkStoredBytes(store, key, digest, etag);
    if (found.status !== 'same') return false;
    // An existing immutable object reused after checking its bytes (the #36 reuse counters), found by a read first.
    count('upload.reused');
    count('upload.reused.bytes', bytes?.byteLength ?? found.read);
    count('upload.verified-existing');
    return true;
  };
  return {
    verified: (key, digest) => verifiedKeys.get(key) === digest,
    markVerified: (key, digest) => {
      verifiedKeys.set(key, digest);
    },
    async verifyExisting(key, digest) {
      if (verifiedKeys.get(key) === digest) return true;
      const pending = inflight.get(key);
      if (pending && pending.digest === digest && (await pending.done)) return true;
      return readFirst(key, digest);
    },
    async put(key, bytes, contentType) {
      const digest = digestBytes(bytes);
      if (verifiedKeys.get(key) === digest || inflight.get(key)?.digest === digest) count('upload.deduplicated');
      await once(key, digest, async () => {
        if (await readFirst(key, digest, bytes)) return true;
        await putEntryObject(store, key, bytes, contentType);
        return true;
      });
    },
  };
}

/** Every object key a content release references (entryObjectKeys of each entry): what an upload session expects. */
export function referencedObjects(cr: ContentReleaseRecord, prefix: KeyPrefix): Set<string> {
  const keys = new Set<string>();
  for (const entry of Object.values(cr.entries)) {
    for (const { key } of entryObjectKeys(entry, prefix)) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * The file keys of code release `cdId` when this publisher prepared it before (`known`: its state
 * database recorded the release's provenance), else none: what an upload session of its files
 * expects. Such a session checks each file first (a conditional read; the bytes only when the store's
 * ETag cannot prove them) and sends only what is missing; a file holding other bytes still fails as an
 * integrity error. A release prepared for the first time reads nothing first (no extra request).
 */
export function knownCodeFileKeys(known: boolean, cdId: CodeReleaseId, files: Iterable<string>): Set<string> {
  return known ? new Set([...files].map((file) => codeFileKey(cdId, file))) : new Set();
}

/** One item per key (entries of one release share media); items with the same key carry the same content address. */
export function uniqueByKey<T extends { key: string }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.key, item] as const)).values()];
}
