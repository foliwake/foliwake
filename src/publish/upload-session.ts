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
// - Head first (no-copy, contract §2): a shared media key `media/<sha256>.<ext>` whose stored object has the
//   size of the bytes is not uploaded and not read. Trust: this engine writes such a key only create-only,
//   with the bytes whose SHA-256 names it, and nothing deletes it; the size check catches a truncated
//   object. FOLIWAKE_VERIFY_EXISTING=1 (verifyExisting) replaces the shortcut: an existing shared object is
//   read and its SHA-256 compared before any upload (its bytes are still not sent); in that mode no ETag stands in
//   for a read anywhere in the session (read first, or an object another writer created meanwhile). After its commit an
//   operation asks `recheckSkipped()`, which heads every skipped key again and reports the missing ones and
//   the ones whose check failed: a check of that trust, not a part of the protocol.
// - Bounded concurrency is the caller's: it runs independent session calls of one phase at
//   most its object concurrency at a time (src/shared/bounded.ts).
import {
  checkStoredBytes,
  knownContentEtag,
  rememberContentEtag,
} from '@foliwake/versioned-repository/store';
import { isSharedMediaKey } from '@foliwake/versioned-repository/foliwake-records';

import { toldFailure } from './told-failure.js';
import { digestBytes } from '../shared/canonical.js';
import { count } from '../observability/timings.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { checkStoredFile } from '../store/whole-reads.js';
import { putEntryObjectVerified } from './object-copy.js';
import { type FileUpload, fileDigestOf, putFileVerified } from './upload-files.js';
import type { Upload as PreparedUpload, UploadFile } from './snapshot.js';
import { type CodeReleaseId, type ContentReleaseRecord, type KeyPrefix, codeFileKey, entryObjectKeys } from './records.js';

export interface UploadSession {
  /** Create-only upload of `bytes` to `key` (deduplicated; read first when expected). */
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The same for a pinned data file, streamed from disk (upload-files.ts), never held whole in memory. */
  putFile(key: string, file: UploadFile, contentType: string): Promise<void>;
  /** True when the stored object at `key` is verified to have SHA-256 `digest` (only keys the session expects are read). */
  verifyExisting(key: string, digest: string): Promise<boolean>;
  /** Whether this operation already verified `key` with `digest`. */
  verified(key: string, digest: string): boolean;
  /** Records a verification made by the caller (it read the bytes and compared their SHA-256). */
  markVerified(key: string, digest: string): void;
  /**
   * Every key this session skipped by its size (head first), asked again after a commit: the ones the
   * store no longer has, and the ones whose check failed (with why). Never throws for one key's failure.
   * `forEach` bounds the requests (the publisher's forEachBounded).
   */
  recheckSkipped(forEach: ForEachBounded): Promise<SkippedRecheck>;
}

/** What recheckSkipped() found: keys gone from the store, and keys whose check failed. */
export interface SkippedRecheck {
  missing: string[];
  unchecked: Array<{ key: string; reason: string }>;
}

/** Runs `fn` for every item, a bounded number at a time (src/publish/receipts.ts forEachBounded). */
type ForEachBounded = <T>(items: readonly T[], fn: (item: T) => Promise<void>) => Promise<void>;

export interface UploadSessionOptions {
  /** FOLIWAKE_VERIFY_EXISTING=1: no head-first shortcut; an existing object is read back (verifyExistingOf). */
  verifyExisting?: boolean;
}

/** Whether existing objects are read back, not trusted by their size: the option, else FOLIWAKE_VERIFY_EXISTING=1. */
export function verifyExistingOf(option: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return option ?? env.FOLIWAKE_VERIFY_EXISTING === '1';
}

// A shared media key already stored with the upload's size: skipped, nothing sent or read (see the header).
async function storedWithSize(store: Store, key: string, size: number): Promise<boolean> {
  if (!store.head) return false;
  const found = await store.head(key);
  if (found.status !== 'ok' || found.size !== size) return false;
  count('upload.head-skipped');
  count('upload.head-skipped.bytes', size);
  return true;
}

/** How an upload's stored copy is checked: by a plain read, or hashed as it streams (a data file). */
const checkStoredOf = (upload: Upload) => (upload.file ? checkStoredFile : checkStoredBytes);

// verifyExisting: a shared media key already holding the upload's bytes, read back and its SHA-256 compared (no
// ETag shortcut: the point is to read them); nothing is sent. Other bytes there are an integrity failure at once:
// nothing later may accept the key. Only a missing object goes on to be uploaded.
async function storedAndRead(store: Store, upload: Upload): Promise<boolean> {
  const { key, digest } = upload;
  const found = await checkStoredOf(upload)(store, key, digest, null);
  if (found.status === 'different') {
    throw new StoreError('integrity', `Immutable key ${key} already holds different bytes`);
  }
  if (found.status !== 'same') return false;
  count('upload.reused');
  count('upload.reused.bytes', sizeOf(upload));
  count('upload.verified-existing');
  return true;
}

/** What a shared media key's stored object spares an upload: `skipped` by its size, `read` back, or null. */
type ExistingShared = 'skipped' | 'read' | null;

async function existingSharedMedia(store: Store, upload: Upload, verifyExisting: boolean): Promise<ExistingShared> {
  if (!isSharedMediaKey(upload.key)) return null;
  if (verifyExisting) return (await storedAndRead(store, upload)) ? 'read' : null;
  return (await storedWithSize(store, upload.key, sizeOf(upload))) ? 'skipped' : null;
}

// Read first (see the header): a key the base release references, checked against `digest` before an upload.
// `bytes`: the bytes to be stored, when the caller holds them (their MD5 lets the store answer without
// sending them back: @foliwake/versioned-repository/store stored-bytes.ts). verifyExisting: no ETag, a read.
async function readFirst(
  { store, expected, verifyExisting }: Pick<UploadContext, 'store' | 'expected' | 'verifyExisting'>,
  { key, digest, bytes, file }: { key: string; digest: string; bytes?: Uint8Array; file?: UploadFile },
): Promise<boolean> {
  if (!expected.has(key)) return false;
  const check = file ? checkStoredFile : checkStoredBytes;
  const found = await check(store, key, digest, readFirstEtag(verifyExisting, digest, bytes));
  if (found.status !== 'same') return false;
  // An existing immutable object reused after checking its bytes (the #36 reuse counters), found by a read first.
  count('upload.reused');
  count('upload.reused.bytes', bytes?.byteLength ?? file?.bytes ?? found.read);
  count('upload.verified-existing');
  return true;
}

// The ETag a read first may be answered with: none in verify mode (the bytes are read and their SHA-256 compared).
function readFirstEtag(
  verifyExisting: boolean,
  digest: string,
  bytes?: Uint8Array,
): ReturnType<typeof knownContentEtag> {
  if (verifyExisting) return null;
  return bytes === undefined ? knownContentEtag(digest) : rememberContentEtag(digest, bytes);
}

/** One object to store: its key, its bytes in memory or its pinned file, their digest and content type. */
type Upload = { key: string; digest: string; contentType: string } & (
  | { bytes: Uint8Array; file?: undefined }
  | { file: UploadFile; bytes?: undefined }
);

const sizeOf = (upload: Upload): number => (upload.file ? upload.file.bytes : upload.bytes.byteLength);

// The create-only write of an upload: streamed from its pinned file, or its bytes.
function putVerified(store: Store, upload: Upload, verifyExisting: boolean): Promise<void> {
  const { key, contentType } = upload;
  if (upload.file === undefined) {
    return putEntryObjectVerified(store, { key, bytes: upload.bytes, contentType }, verifyExisting);
  }
  const file: FileUpload = { key, file: upload.file, contentType };
  return putFileVerified(store, file, verifyExisting);
}

/** What one upload needs of its session. */
interface UploadContext {
  store: Store;
  expected: ReadonlySet<string>;
  verifyExisting: boolean;
  skipped: Set<string>;
}

// One upload: skipped or read back when the shared object is there, read first when expected, else written
// create-only (in verify mode an object another writer created meanwhile is read back too).
// True when the stored bytes are verified by their SHA-256; a skip by size is not.
async function uploadOne(context: UploadContext, upload: Upload): Promise<boolean> {
  const { store, verifyExisting, skipped } = context;
  const existing = await existingSharedMedia(store, upload, verifyExisting);
  if (existing === 'skipped') skipped.add(upload.key);
  if (existing === 'skipped') return false; // trusted by its size only: never counted as verified
  if (existing === 'read') return true;
  if (await readFirst(context, upload)) return true;
  await putVerified(store, upload, verifyExisting);
  return true;
}

export function createUploadSession(
  store: Store,
  expected: ReadonlySet<string> = new Set(),
  { verifyExisting = false }: UploadSessionOptions = {},
): UploadSession {
  const context: UploadContext = { store, expected, verifyExisting, skipped: new Set() };
  const verifiedKeys = new Map<string, string>(); // key → SHA-256 verified there by this operation
  const inflight = new Map<string, { digest: string; done: Promise<boolean> }>(); // key → its first check/upload
  const once = (key: string, digest: string, run: () => Promise<boolean>): Promise<boolean> => {
    if (verifiedKeys.get(key) === digest) return Promise.resolve(true); // stored, and its bytes compared
    const pending = inflight.get(key);
    if (pending && pending.digest === digest) return pending.done;
    const done = run().then((ok) => {
      if (ok) verifiedKeys.set(key, digest);
      return ok;
    });
    inflight.set(key, { digest, done });
    return done;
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
      return readFirst(context, { key, digest });
    },
    async put(key, bytes, contentType) {
      const digest = digestBytes(bytes);
      if (verifiedKeys.get(key) === digest || inflight.get(key)?.digest === digest) count('upload.deduplicated');
      await once(key, digest, () => uploadOne(context, { key, bytes, digest, contentType }));
    },
    async putFile(key, file, contentType) {
      const digest = fileDigestOf(file);
      if (verifiedKeys.get(key) === digest || inflight.get(key)?.digest === digest) count('upload.deduplicated');
      await once(key, digest, () => uploadOne(context, { key, file, digest, contentType }));
    },
    recheckSkipped: (forEach) => recheck(store, [...context.skipped], forEach),
  };
}

// Heads every key again; one key's failure is recorded and the others are still asked.
async function recheck(store: Store, keys: readonly string[], forEach: ForEachBounded): Promise<SkippedRecheck> {
  const found: SkippedRecheck = { missing: [], unchecked: [] };
  const head = store.head?.bind(store);
  if (!head) return found;
  await forEach(keys, async (key) => {
    try {
      if ((await head(key)).status !== 'ok') found.missing.push(key);
    } catch (error) {
      found.unchecked.push({ key, reason: toldFailure(error) ?? 'no answer' });
    }
  });
  found.missing.sort();
  found.unchecked.sort((a, b) => (a.key < b.key ? -1 : 1));
  return found;
}

/** One prepared upload through a session: its bytes, or its pinned file streamed. */
export function putUpload(session: UploadSession, upload: PreparedUpload): Promise<void> {
  if (upload.file) return session.putFile(upload.key, upload.file, upload.contentType);
  return session.put(upload.key, upload.bytes, upload.contentType);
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
