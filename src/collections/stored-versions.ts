// Collection versions read back from the site's store (structured-content.md §6.7): a reviewed publication builds a
// page from the versions its reviewed entry names, never from the newest. Each version is read with its rows and
// index, and every blob must hash to the digest its record names. The pre-render check (review-check.ts) has
// already proved that its rules and the reviewed mapping are those of the compiling code.
import {
  type CollectionVersion,
  type DiffSide,
  digestOf,
  type Digest,
  type LeaksSecret,
  versionPublicTexts,
} from '@foliwake/tabular-core';

import type { Store } from '../store/types.js';
import { type BoundCollection, entitiesOf, type PageCollection, type PageEntities } from './page-entities.js';
import { refuseMarkedVersion } from './access-marks.js';
import { CollectionProblem } from './collection-problem.js';
import type { CodeCollections } from './site-code.js';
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

function compilingOf(site: CodeCollections, name: string): Compiling {
  const collection = site.collections.get(name);
  if (collection === undefined) throw new Error(`pinned entities: the compiling code has no collection ${name}`);
  return { name, model: site.models.get(collection.model)!, collection };
}

/**
 * P6 for a replayed version (structured-content.md §5.3): its public values are checked against the site's
 * credential values of this preparation, before anything renders or caches them, also when the table they were read
 * from is gone. A hit makes the collection unavailable on that page (COLLECTION_SECRET), naming the version's row and
 * the field, never the value.
 */
function secretFree(bound: BoundCollection, leaksSecret: LeaksSecret | null): PageCollection {
  if (leaksSecret === null) return bound;
  const rows = bound.version.blobs.rows as unknown as Array<Record<string, unknown>>;
  const leak = versionPublicTexts(rows, bound.model).find(({ texts }) => texts.some((text) => leaksSecret(text)));
  if (leak === undefined) return bound;
  const message = `version ${bound.version.id} row ${leak.at}, field "${leak.field}" holds a credential value of the site`;
  return { kind: 'unavailable', name: bound.name, code: 'COLLECTION_SECRET', message };
}

/** The same for marks of closed blocks: the version may be from before its code had `readers`. */
function withoutMarks(item: PageCollection, { readers }: CodeCollections): PageCollection {
  if (item.kind !== 'derived') return item;
  const { version, model, name } = item;
  try {
    refuseMarkedVersion(version.id, version.blobs.rows as unknown as Array<Record<string, unknown>>, model, readers);
    return item;
  } catch (error) {
    if (!(error instanceof CollectionProblem)) throw error;
    return { kind: 'unavailable', name, code: error.code, message: error.message };
  }
}

/**
 * The entities a reviewed page is built from: its bound collections at their stored versions, every other
 * collection of the compiling code as it is now (a reference the review did not bind is then a use the comparison
 * refuses). `site`: the compiling code's models and collections; `current`: its collections derived now;
 * `leaksSecret`: the site's credential values for this preparation. A stored version is read and checked once.
 */
export function pinnedEntities(
  store: Pick<Store, 'get'>,
  site: CodeCollections,
  current: PageEntities,
  leaksSecret: LeaksSecret | null,
) {
  const read = new Map<string, Promise<PageCollection>>();
  const one = (name: string, { version, mapping }: PinnedVersions[string]) => {
    const stored = () => storedCollection(store, compilingOf(site, name), version, mapping);
    if (!read.has(version))
      read.set(
        version,
        stored().then((bound) => withoutMarks(secretFree(bound, leaksSecret), site)),
      );
    return read.get(version)!;
  };
  return async (pinned: PinnedVersions): Promise<PageEntities> => {
    const collections = new Map(current.collections);
    for (const [name, at] of Object.entries(pinned)) collections.set(name, await one(name, at));
    return { ...current, collections };
  };
}

/** What a diff reads of a stored version (§4.7): its record and, when keyed, its index; never its rows. */
export async function storedDiffSide(store: Pick<Store, 'get'>, id: string): Promise<DiffSide> {
  const record = (await readVersionRecord(store, id)) as VersionRecord | null;
  if (record === null) throw new VersionUnavailable(`version ${id} is not in the store`);
  const index = record.keyed === true ? await blobOf(store, id, record.index) : null;
  return { record: record as unknown as DiffSide['record'], index: index as DiffSide['index'] };
}

/** What a diff reads of a version derived now. */
export function derivedDiffSide(version: CollectionVersion): DiffSide {
  const { record, blobs } = version;
  return { record: record as unknown as DiffSide['record'], index: blobs.index as DiffSide['index'] };
}
