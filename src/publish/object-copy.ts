// Object requests of a publisher's upload and check phases (code-deploy speed work, 2026-11-12):
// how many run at a time, and the release copy of a reviewed preview object to live.
import {
  checkStoredBytes,
  knownContentEtag,
  rememberContentEtag,
} from '@foliwake/versioned-repository/store';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { digestBytes } from '../shared/canonical.js';
import { count } from '../observability/timings.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { checkStoredFile } from '../store/whole-reads.js';
import { checkCatalogStream } from './catalog-file-checks.js';
import { PublishError } from './errors.js';
import { PREVIEW_PREFIX } from './records.js';

/** Default object requests in flight per phase: R2 and S3 serve distinct keys in parallel, and round trips dominate small objects. */
export const DEFAULT_OBJECT_CONCURRENCY = 16;

/** The object concurrency of a publisher: the option, else FOLIWAKE_STORE_CONCURRENCY, else the default; an integer 1–64. */
export function objectConcurrencyOf(option: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const raw = option ?? (env.FOLIWAKE_STORE_CONCURRENCY === undefined || env.FOLIWAKE_STORE_CONCURRENCY === '' ? DEFAULT_OBJECT_CONCURRENCY : Number(env.FOLIWAKE_STORE_CONCURRENCY));
  if (!Number.isInteger(raw) || raw < 1 || raw > 64) throw new TypeError(`object concurrency must be an integer from 1 to 64 (FOLIWAKE_STORE_CONCURRENCY), got ${String(option ?? env.FOLIWAKE_STORE_CONCURRENCY)}`);
  return raw;
}

/**
 * A shared media key a reviewed preview entry lists (contract §2): live reads that same object, so
 * nothing is copied. It is checked as a live object of the release always was: it must hold the bytes
 * its address names (without them where the store's ETag proves it: stored-bytes.ts). With
 * `verifyExisting` (FOLIWAKE_VERIFY_EXISTING=1) it is read and its SHA-256 compared: no ETag shortcut.
 * A file of the media catalog (`isOfCatalog`) is always hashed as it streams, never held whole.
 */
export async function requireSharedObject(
  store: Store,
  { key, digest, isOfCatalog = false }: { key: string; digest: string; isOfCatalog?: boolean },
  { verifyExisting = false }: { verifyExisting?: boolean } = {},
): Promise<void> {
  const etag = verifyExisting ? null : knownContentEtag(digest);
  const found = isOfCatalog
    ? await checkCatalogStream(store, key, digest)
    : await checkStoredFile(store, key, digest, etag); // a data file is hashed as it streams
  if (found.status === 'same') {
    count('upload.shared-kept');
    return;
  }
  if (found.status === 'different') {
    throw new StoreError('integrity', `Immutable key ${key} already holds different bytes than its address names`);
  }
  throw new PublishError(
    'PUBLISH_PREVIEW_OBJECT_MISSING',
    `The reviewed preview's object ${key} is missing from the store. Prepare the migration again. Live is unchanged.`,
  );
}

/**
 * verifyExisting (FOLIWAKE_VERIFY_EXISTING=1): an object already at the live key is read and its SHA-256
 * compared, never proved by an ETag. True when it holds those bytes; other bytes there are refused at once.
 */
async function liveObjectReadBack(store: Store, { key, digest }: { key: string; digest: string }): Promise<boolean> {
  const found = await checkStoredBytes(store, key, digest, null);
  if (found.status === 'different') {
    throw new StoreError('integrity', `Immutable key ${key} already holds different bytes than its address names`);
  }
  if (found.status === 'same') count('upload.live-kept');
  return found.status === 'same';
}

/**
 * A create-only upload. With verifyExisting (FOLIWAKE_VERIFY_EXISTING=1) an object that was already there
 * (another writer created it first) is read again and its SHA-256 compared: the create-only read-back
 * may take an ETag `304` for it, which verify mode never accepts.
 */
export async function putEntryObjectVerified(
  store: Store,
  { key, bytes, contentType }: { key: string; bytes: Uint8Array; contentType: string },
  verifyExisting: boolean,
): Promise<void> {
  const write = await putEntryObject(store, key, bytes, contentType);
  if (!verifyExisting || write.created) return;
  const found = await checkStoredBytes(store, key, write.digest, null);
  if (found.status !== 'same') {
    throw new StoreError('integrity', `Immutable key ${key} does not hold the bytes just stored there`);
  }
}

/**
 * The live object of a reviewed entry, byte for byte from preview/: bodies, and media of previews made
 * before media keys were shared. A key without a content address is copied as it is; putEntryObject
 * refuses other bytes at an existing key.
 *
 * A content-addressed key that live already references (`onLive`) is checked first, without its
 * bytes where the store's ETag proves them (@foliwake/versioned-repository/store stored-bytes.ts):
 * holding the bytes its address names, it stays as it is, and the preview copy is neither read nor
 * uploaded. The ETag is known when this process saw the bytes (the rebuild of the same deploy
 * uploaded them); otherwise the preview object is read first, as before.
 */
export async function copyPreviewObjectToLive(
  store: Store,
  { key, digest }: { key: string; digest: string | null },
  onLive: ReadonlySet<string>,
  { verifyExisting = false }: { verifyExisting?: boolean } = {},
): Promise<void> {
  if (verifyExisting && digest !== null && (await liveObjectReadBack(store, { key, digest }))) return;
  const readPreview = async () => {
    const object = await store.get(`${PREVIEW_PREFIX}${key}`);
    if (object.status !== 'ok' || (digest !== null && digestBytes(object.body) !== digest)) {
      throw new PublishError('PUBLISH_PREVIEW_OBJECT_MISSING', `The reviewed preview's object ${key} is missing from the store or not the bytes its address names. Prepare the migration again. Live is unchanged.`);
    }
    if (digest !== null) rememberContentEtag(digest, object.body);
    return object;
  };
  let object: Awaited<ReturnType<typeof readPreview>> | null = null;
  if (digest !== null && onLive.has(key) && !verifyExisting) {
    if (knownContentEtag(digest) === null) object = await readPreview();
    if (knownContentEtag(digest) !== null && (await checkStoredBytes(store, key, digest)).status === 'same') {
      count('upload.live-kept');
      return;
    }
  }
  object ??= await readPreview();
  const contentType = object.contentType ?? 'application/octet-stream';
  await putEntryObjectVerified(store, { key, bytes: object.body, contentType }, verifyExisting);
}
