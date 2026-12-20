// Collection versions in the site's store (docs/contracts/structured-content.md §5.5): private keys under
// `collections/v1/`, served by no route. Every key is written create-only; an existing key with other bytes is an
// integrity failure, never replaced. A version of another site is not in this site's store: it reads as missing.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';
import { bytesDigest, type Derived, digestOf } from '@foliwake/tabular-core';

import type { Store } from '../store/types.js';

export const COLLECTIONS_PREFIX = 'collections/v1/';

const VERSION_ID = /^cv_[0-9a-f]{64}$/;
const JSON_TYPE = 'application/json';

export const versionKey = (id: string): string => `${COLLECTIONS_PREFIX}versions/${id}.json`;
export const blobKey = (digest: string): string =>
  `${COLLECTIONS_PREFIX}blobs/sha256/${digest.slice('sha256:'.length)}`;
export const derivationKey = (id: string, digest: string): string =>
  `${COLLECTIONS_PREFIX}derivations/${id}/${digest.slice('sha256:'.length)}.json`;

/** Thrown when a create-only key already holds other bytes. */
export class CollectionStoreIntegrity extends Error {}

async function putOnce(store: Pick<Store, 'get' | 'putCreateOnly'>, key: string, bytes: Uint8Array): Promise<void> {
  const put = await store.putCreateOnly(key, bytes, JSON_TYPE);
  if (put.status === 'created') return;
  const existing = await store.get(key);
  if (existing.status === 'ok' && bytesDigest(existing.body) === bytesDigest(bytes)) return;
  throw new CollectionStoreIntegrity(`${key} holds other bytes than the version it names`);
}

/** Writes a derived version: its blobs, its derivation record, then its record (the record last). */
export async function writeVersion(store: Pick<Store, 'get' | 'putCreateOnly'>, derived: Derived): Promise<void> {
  const { version, derivation } = derived;
  const blobs = [version.blobs.rules, version.blobs.rows, version.blobs.index].filter((b) => b !== null);
  for (const blob of blobs) await putOnce(store, blobKey(digestOf(blob)), canonicalJsonBytes(blob as JsonValue));
  await putOnce(store, derivationKey(version.id, digestOf(derivation)), canonicalJsonBytes(derivation));
  await putOnce(store, versionKey(version.id), canonicalJsonBytes(version.record));
}

/** The record of a version of this site's store, or null when it has none (also for any malformed ID). */
export async function readVersionRecord(store: Pick<Store, 'get'>, id: string): Promise<unknown> {
  if (!VERSION_ID.test(id)) return null;
  const object = await store.get(versionKey(id));
  if (object.status !== 'ok') return null;
  const record: unknown = JSON.parse(object.body.toString('utf8'));
  if (`cv_${digestOf(record).slice('sha256:'.length)}` !== id) {
    throw new CollectionStoreIntegrity(`${versionKey(id)} does not hash to its ID`);
  }
  return record;
}

/** The rules blob a version names, checked against its digest; null when the version or the blob is not stored. */
export async function readVersionRules(store: Pick<Store, 'get'>, id: string): Promise<JsonValue | null> {
  const record = (await readVersionRecord(store, id)) as { rules?: unknown } | null;
  if (record === null || typeof record.rules !== 'string') return null;
  const object = await store.get(blobKey(record.rules));
  if (object.status !== 'ok') return null;
  const blob = JSON.parse(object.body.toString('utf8')) as JsonValue;
  if (digestOf(blob) !== record.rules) {
    throw new CollectionStoreIntegrity(`${blobKey(record.rules)} does not hash to its name`);
  }
  return blob;
}
