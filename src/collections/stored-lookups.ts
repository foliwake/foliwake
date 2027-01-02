// The stored history and version objects of lookups (docs/contracts/releases-delivery.md §3.10), read for whoever
// tells of them or carries them on. Each is named by its digest: one whose bytes are others is taken as missing.
import { type LookupHistory, parseLookupHistory } from '@foliwake/release-formats/lookup-history';
import {
  lookupHistoryKey,
  type LookupVersion,
  type LookupVersionId,
  lookupVersionKey,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';

import { type Digest, digestBytes } from '../shared/canonical.js';
import type { Store } from '../store/types.js';

type Reads = Pick<Store, 'get'>;

async function wholeObject(store: Reads, key: string, digest: string): Promise<Buffer | null> {
  const object = await store.get(key);
  return object.status === 'ok' && digestBytes(object.body) === digest ? object.body : null;
}

/** Null: it is missing, damaged, or that of another collection. */
export async function storedHistory(store: Reads, name: string, digest: Digest): Promise<LookupHistory | null> {
  const bytes = await wholeObject(store, lookupHistoryKey(digest), digest);
  return bytes === null ? null : parseLookupHistory(bytes, name);
}

/** Null: it is missing or damaged. */
export async function storedVersion(store: Reads, id: LookupVersionId): Promise<LookupVersion | null> {
  const bytes = await wholeObject(store, lookupVersionKey(id), `sha256:${id.slice('cp_'.length)}`);
  return bytes === null ? null : parseLookupVersion(bytes);
}
