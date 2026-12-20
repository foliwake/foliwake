// Collection versions read back from the site's store (structured-content.md §6.7): a reviewed publication builds a
// page from the versions its reviewed entry names, never from the newest. Each version is read with its rows and
// index, and every blob must hash to the digest its record names. The pre-render check (review-check.ts) has
// already proved that its rules and the reviewed mapping are those of the compiling code.
import { type CollectionSite, type CollectionVersion, digestOf, type Digest } from '@foliwake/tabular-core';

import type { Store } from '../store/types.js';
import { type BoundCollection, entitiesOf, type PageEntities } from './page-entities.js';
import { blobKey, CollectionStoreIntegrity, readVersionRecord } from './version-store.js';

/** Thrown when a bound version, or a blob it names, is not in the store. */
export class VersionUnavailable extends Error {}

type VersionRecord = Record<string, unknown>;

async function blobOf(store: Pick<Store, 'get'>, id: string, digest: unknown): Promise<unknown> {
  if (typeof digest !== 'string') throw new CollectionStoreIntegrity(`version ${id} names no blob`);
  const object = await store.get(blobKey(digest));
  if (object.status !== 'ok') throw new VersionUnavailable(`a blob of version ${id} is not in the store`);
  const value: unknown = JSON.parse(object.body.toString('utf8'));
  if (digestOf(value) !== digest) throw new CollectionStoreIntegrity(`${blobKey(digest)} does not hash to its name`);
  return value;
}

async function storedVersion(store: Pick<Store, 'get'>, id: string): Promise<CollectionVersion> {
  const record = (await readVersionRecord(store, id)) as VersionRecord | null;
  if (record === null) throw new VersionUnavailable(`version ${id} is not in the store`);
  const rules = await blobOf(store, id, record.rules);
  const rows = await blobOf(store, id, record.rows);
  const index = record.keyed === true ? await blobOf(store, id, record.index) : null;
  return { id, record: record as never, blobs: { rules: rules as never, rows: rows as never, index: index as never } };
}

/** The compiling code's definition of one collection: its model and its config. */
type Compiling = Pick<BoundCollection, 'name' | 'model' | 'collection'>;

/** One collection of the compiling code at a stored version, under the reviewed mapping. */
async function storedCollection(
  store: Pick<Store, 'get'>,
  compiling: Compiling,
  id: string,
  mapping: Digest,
): Promise<BoundCollection> {
  const version = await storedVersion(store, id);
  if ((version.record as VersionRecord).collection !== compiling.name) {
    throw new CollectionStoreIntegrity(`version ${id} is not a version of ${compiling.name}`);
  }
  const entities = entitiesOf(compiling.model, compiling.collection, version);
  return { kind: 'derived', ...compiling, version, mapping, derived: null, entities };
}

/** What a reviewed page is built from: per bound collection, its version and the mapping it was validated under. */
export type PinnedVersions = Readonly<Record<string, { version: string; mapping: Digest }>>;

function compilingOf(site: CollectionSite, name: string): Compiling {
  const collection = site.collections.get(name);
  if (collection === undefined) throw new Error(`pinned entities: the compiling code has no collection ${name}`);
  return { name, model: site.models.get(collection.model)!, collection };
}

/**
 * The entities a reviewed page is built from: its bound collections at their stored versions, every other
 * collection of the compiling code as it is now (a reference the review did not bind is then a use the comparison
 * refuses). `site`: the compiling code's models and collections; `current`: its collections derived now. A stored
 * version is read once per preparation.
 */
export function pinnedEntities(store: Pick<Store, 'get'>, site: CollectionSite, current: PageEntities) {
  const read = new Map<string, Promise<BoundCollection>>();
  const one = (name: string, { version, mapping }: PinnedVersions[string]) => {
    if (!read.has(version)) read.set(version, storedCollection(store, compilingOf(site, name), version, mapping));
    return read.get(version)!;
  };
  return async (pinned: PinnedVersions): Promise<PageEntities> => {
    const collections = new Map(current.collections);
    for (const [name, at] of Object.entries(pinned)) collections.set(name, await one(name, at));
    return { ...current, collections };
  };
}
