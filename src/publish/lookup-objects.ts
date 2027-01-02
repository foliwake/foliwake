// The stored objects that the lookups of a live release need (docs/contracts/releases-delivery.md §3.10): the
// history it carries on, and, right before each live write, everything that it newly names.
import { emptyHistory, historyObject, type LookupHistory } from '@foliwake/release-formats/lookup-history';
import {
  LOOKUP_TYPE,
  lookupFileKey,
  lookupHistoryKey,
  lookupMediaKeys,
  lookupVersionKey,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { storedHistory } from '../collections/stored-lookups.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { ownValue } from '../shared/own-value.js';
import type { Store } from '../store/types.js';
import { STILL } from './current-lookups.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LookupObjects } from './intent-parts.js';
import { choiceOf } from './lookup-moves.js';
import type { ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import type { boundedUploads } from './receipts.js';
import type { SiteReleaseLookup } from './records.js';

/** The history a live entry names, checked against its digest; an empty one before the first version. */
export async function readHistory(
  store: Pick<Store, 'get'>,
  name: string,
  entry: SiteReleaseLookup | undefined,
): Promise<LookupHistory> {
  if (entry?.history === undefined) return emptyHistory(name);
  const history = await storedHistory(store, name, entry.history);
  if (history !== null) return history;
  const what = `The history of the lookup "${name}" (${entry.history}) is missing or damaged`;
  throw new PublishError('PUBLISH_LOOKUP_DAMAGED', `${what}, so no release can carry it on. ${STILL}`);
}

/** Whether the store has an object, without reading it where the store can tell. */
export async function hasObject(store: Pick<Store, 'get' | 'head'>, key: string): Promise<boolean> {
  return (store.head === undefined ? await store.get(key) : await store.head(key)).status === 'ok';
}

/** Stores a history; its digest, as an entry names it. */
export async function storeHistory(store: Store, history: LookupHistory): Promise<Digest> {
  const { digest, bytes } = historyObject(history);
  await putEntryObject(store, lookupHistoryKey(digest), bytes, LOOKUP_TYPE);
  return digest;
}

/** What a release names that live does not: looked at again before the release is committed. */
export function newObjects(
  { lookups = {} }: ReleaseLookups,
  entries: Record<string, SiteReleaseLookup>,
): LookupObjects[] {
  return Object.entries(entries).flatMap(([name, entry]) => {
    const was = ownValue(lookups, name);
    const { history } = entry;
    const current = entry.version === was?.version ? null : choiceOf(entry);
    if (history === undefined || (current === null && history === was?.history)) return [];
    return [{ name, history, ...(current === null ? {} : { current }) }];
  });
}

export interface LookupObjectSteps extends ReturnType<typeof boundedUploads> {
  /** FOLIWAKE_VERIFY_EXISTING: what the store has already is read and compared, not only asked for. */
  verifyExisting: boolean;
}

export function lookupObjects({ store }: PublisherCore, { forEachBounded, verifyExisting }: LookupObjectSteps) {
  /** The stored object of a digest, whole, or a refusal before the live write. */
  async function requireObject(name: string, key: string, digest: string): Promise<Buffer> {
    const object = await store.get(key);
    if (object.status === 'ok' && digestBytes(object.body) === digest) return object.body;
    throw new PublishError(
      'PUBLISH_LOOKUP_DAMAGED',
      `The lookup "${name}" names ${key}, which is missing or damaged. ${STILL}`,
    );
  }

  /** A public file of a picture, named by its hash: asked for, and read only when the publisher verifies everything. */
  async function requireThere(name: string, key: string): Promise<void> {
    const digest = `sha256:${key.slice('media/'.length, key.lastIndexOf('.'))}`;
    if (verifyExisting) return void (await requireObject(name, key, digest));
    if (await hasObject(store, key)) return;
    throw new PublishError('PUBLISH_LOOKUP_DAMAGED', `The lookup "${name}" shows ${key}, which is missing. ${STILL}`);
  }

  /** Before every live write, a recovery's included: what the release newly names is there, with its digests. */
  async function requireLookups({ lookup_objects: objects = [] }: PublishIntent): Promise<void> {
    for (const { name, history, current } of objects) {
      await requireObject(name, lookupHistoryKey(history), history);
      if (current === undefined) continue;
      const { version } = current;
      const bytes = await requireObject(name, lookupVersionKey(version), `sha256:${version.slice('cp_'.length)}`);
      const { files = [], media = [] } = parseLookupVersion(bytes) ?? {};
      await forEachBounded(files, async ({ digest }) => {
        await requireObject(name, lookupFileKey(digest), digest);
      });
      await forEachBounded(lookupMediaKeys(media), (key) => requireThere(name, key));
    }
  }

  return { requireLookups };
}
