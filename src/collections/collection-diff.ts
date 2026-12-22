// `foliwake collection diff` (docs/contracts/structured-content.md §4.7): the versions a channel's pages are bound to
// (or a named one) against the version derived now (or a named one). Both must be versions of the named collection.
// Entities are named by `entityHash`, never by key (P7), with how many pages use each: exact when the usage of every
// bound page is known, a lower bound otherwise (`unknownPages` says how many pages are unknown), null without an index.
import { diffVersions, type DiffSide, type EntityId, entityHash, type VersionDiff } from '@foliwake/tabular-core';

import { pagesUsing, type UsageIndex } from '../bindings/usage.js';
import type { Store } from '../store/types.js';
import { type Channel, channelMarks, readChannelEntries } from './channel-marks.js';
import { entityKey } from './entity-usage.js';
import type { PageEntities } from './page-entities.js';
import type { CollectionReading } from './reading.js';
import { collectionsOf } from './status.js';
import { derivedDiffSide, storedDiffSide } from './stored-versions.js';
import { CollectionProblem } from './table-source.js';

/** One entity of a diff as a report names it, and how many of the channel's pages use it (null: not known). */
export interface DiffEntity {
  entity: string;
  pages: number | null;
}

export interface CollectionDiff {
  name: string;
  from: string;
  to: string;
  diff: Omit<VersionDiff, 'added' | 'removed' | 'changed'>;
  added: DiffEntity[];
  removed: DiffEntity[];
  changed: DiffEntity[];
  /** Bound pages whose usage is unknown: the page counts are lower bounds when it is above 0; null without an index. */
  unknownPages: number | null;
}

function named(ids: EntityId[], name: string, usage: UsageIndex | null): DiffEntity[] {
  const pages = ({ scope, key }: EntityId) =>
    usage === null ? null : pagesUsing(usage, name, entityKey(scope, key)).length;
  return ids
    .map((id) => ({ entity: entityHash(id), pages: pages(id) }))
    .sort((a, b) => (b.pages ?? 0) - (a.pages ?? 0));
}

/** A stored version of collection `name`; a version of another collection is refused. */
async function storedSide(store: Pick<Store, 'get'>, name: string, id: string): Promise<DiffSide> {
  const side = await storedDiffSide(store, id);
  if (side.record.collection !== name) {
    throw new CollectionProblem('COLLECTION_VERSION_OTHER', `version ${id} is not a version of ${name}`);
  }
  return side;
}

/** The version a diff goes to: `to` from the store, else the one derived now. */
async function targetOf(store: Pick<Store, 'get'>, name: string, entities: PageEntities | null, to?: string) {
  if (to !== undefined) return { id: to, side: await storedSide(store, name, to) };
  const now = entities?.collections.get(name);
  if (now?.kind !== 'derived') throw new CollectionProblem('COLLECTION_UNKNOWN', `${name} has no version now`);
  return { id: now.version.id, side: derivedDiffSide(now.version) };
}

/**
 * The diff of collection `name` from each version the channel's pages are bound to (or `from`) to the version derived
 * now (or `to`). Versions are read from the store; one derived now needs the site's tables.
 */
export async function collectionDiffs(
  reading: CollectionReading | null,
  store: Pick<Store, 'get' | 'putCreateOnly'> & Partial<Pick<Store, 'head'>>,
  channel: Channel,
  name: string,
  { from, to }: { from?: string; to?: string } = {},
): Promise<CollectionDiff[]> {
  const entries = await readChannelEntries(store, channel);
  const marks = entries === null ? null : await channelMarks(reading, store, entries);
  const target = await targetOf(store, name, marks?.entities ?? null, to);
  const bound = entries === null ? [] : (collectionsOf(entries, null).find((c) => c.name === name)?.bound ?? []);
  const froms = from !== undefined ? [from] : bound.map((b) => b.version);
  const usage = marks?.usage ?? null;
  const unknownPages = usage === null ? null : usage.unknown.length;
  const diffs: CollectionDiff[] = [];
  for (const version of froms) {
    const { added, removed, changed, ...diff } = diffVersions(await storedSide(store, name, version), target.side);
    const entities = { added: named(added, name, usage), removed: named(removed, name, usage) };
    const one = { name, from: version, to: target.id, diff, ...entities, changed: named(changed, name, usage) };
    diffs.push({ ...one, unknownPages });
  }
  return diffs;
}
