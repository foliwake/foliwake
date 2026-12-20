// `foliwake collection status` and `diff` (docs/contracts/structured-content.md §6.6, §6.9): for a channel of the
// site, each collection's version derived now against the versions its pages are bound to, the pages marked "data
// updated" and how the marking went; and the diff of a bound version against the one derived now. Reports name pages
// by path and references as the pages wrote them; entities of a diff by `entityHash`, never by key (P7).
import { diffVersions, type EntityId, entityHash, type VersionDiff } from '@foliwake/tabular-core';

import { pagesUsing, type UsageIndex, type UsageOrigin } from '../bindings/usage.js';
import type { Store } from '../store/types.js';
import { type Channel, type ChannelEntries, channelMarks, readChannelEntries } from './channel-marks.js';
import type { DataUpdate } from './data-updated.js';
import { entityKey } from './entity-usage.js';
import type { PageEntities } from './page-entities.js';
import type { CollectionReading } from './reading.js';
import { derivedDiffSide, storedDiffSide } from './stored-versions.js';
import { CollectionProblem } from './table-source.js';

/** A collection now, and the versions the channel's pages are bound to. */
export interface CollectionState {
  name: string;
  /** The version derived now; null with `problem` when it cannot be derived. */
  now: { version: string; count: number } | null;
  problem: { code: string; message: string } | null;
  /** Bound version → how many pages are bound to it, most first. */
  bound: Array<{ version: string; pages: number }>;
}

export interface MarkedPage {
  id: string;
  path: string;
  update: DataUpdate;
}

export interface CollectionStatus {
  channel: Channel;
  siteRelease: string;
  code: string | null;
  collections: CollectionState[];
  /** Pages with a binding, pages compared use by use, the marked ones and those whose usage is unknown. */
  pages: { bound: number; compared: number; marked: MarkedPage[]; unknown: Array<{ id: string; path: string }> };
  /** How the usage index was had, and how long marking took (usage index included), in milliseconds. */
  usage: { origin: UsageOrigin | null; markingMs: number };
}

function boundCounts(channel: ChannelEntries): Map<string, Map<string, number>> {
  const counts = new Map<string, Map<string, number>>();
  for (const entry of channel.entries) {
    for (const [name, version] of Object.entries(entry.metadata.entities?.versions ?? {})) {
      if (!counts.has(name)) counts.set(name, new Map());
      const byVersion = counts.get(name)!;
      byVersion.set(version, (byVersion.get(version) ?? 0) + 1);
    }
  }
  return counts;
}

function stateOf(name: string, entities: PageEntities | null, bound: Map<string, number> | undefined) {
  const item = entities?.collections.get(name);
  const derived = item?.kind === 'derived' ? item : null;
  const count = derived === null ? 0 : (derived.version.record as { count: number }).count;
  const problem = item?.kind === 'unavailable' ? { code: item.code, message: item.message } : null;
  const versions = [...(bound ?? new Map<string, number>())].map(([version, pages]) => ({ version, pages }));
  versions.sort((a, b) => b.pages - a.pages || (a.version < b.version ? -1 : 1));
  const now = derived === null ? null : { version: derived.version.id, count };
  return { name, now, problem, bound: versions };
}

function collectionsOf(channel: ChannelEntries, entities: PageEntities | null): CollectionState[] {
  const bound = boundCounts(channel);
  const names = new Set([...(entities?.collections.keys() ?? []), ...bound.keys()]);
  return [...names].sort().map((name) => stateOf(name, entities, bound.get(name)));
}

/** The status of `channel`; null when it has no release. `reading`: null on a site without the setting. */
export async function collectionStatus(
  reading: CollectionReading | null,
  store: Pick<Store, 'get' | 'putCreateOnly'>,
  channel: Channel,
): Promise<CollectionStatus | null> {
  const entries = await readChannelEntries(store, channel);
  if (entries === null) return null;
  const started = performance.now();
  const marks = await channelMarks(reading, store, entries);
  const markingMs = Math.round(performance.now() - started);
  const pathOf = new Map(entries.entries.map((entry) => [entry.page_id, entry.path]));
  const marking = marks.marking;
  const marked = [...(marking?.marked ?? [])].map(([id, update]) => ({ id, path: pathOf.get(id)!, update }));
  const unknown = (marking?.unknown ?? []).map((id) => ({ id, path: pathOf.get(id)! }));
  const pages = { bound: marking?.bound ?? 0, compared: marking?.compared ?? 0, marked, unknown };
  marked.sort((a, b) => (a.path < b.path ? -1 : 1));
  const base = { channel, siteRelease: entries.siteRelease, code: entries.code };
  return {
    ...base,
    collections: collectionsOf(entries, marks.entities),
    pages,
    usage: { origin: marks.usageOrigin, markingMs },
  };
}

/** One entity of a diff as a report names it, with how many of the channel's pages use it. */
export interface DiffEntity {
  entity: string;
  pages: number;
}

export interface CollectionDiff {
  name: string;
  from: string;
  to: string;
  diff: Omit<VersionDiff, 'added' | 'removed' | 'changed'>;
  added: DiffEntity[];
  removed: DiffEntity[];
  changed: DiffEntity[];
}

function named(ids: EntityId[], name: string, usage: UsageIndex | null): DiffEntity[] {
  const pages = ({ scope, key }: EntityId) =>
    usage === null ? 0 : pagesUsing(usage, name, entityKey(scope, key)).length;
  return ids.map((id) => ({ entity: entityHash(id), pages: pages(id) })).sort((a, b) => b.pages - a.pages);
}

/**
 * The diff of collection `name` from each version the channel's pages are bound to (or `from`) to the version derived
 * now (or `to`). Versions are read from the store; one derived now needs the site's tables.
 */
export async function collectionDiffs(
  reading: CollectionReading | null,
  store: Pick<Store, 'get' | 'putCreateOnly'>,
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
  const diffs: CollectionDiff[] = [];
  for (const version of froms) {
    const { added, removed, changed, ...diff } = diffVersions(await storedDiffSide(store, version), target.side);
    const entities = { added: named(added, name, usage), removed: named(removed, name, usage) };
    diffs.push({ name, from: version, to: target.id, diff, ...entities, changed: named(changed, name, usage) });
  }
  return diffs;
}

/** The version a diff goes to: `to` from the store, else the one derived now. */
async function targetOf(store: Pick<Store, 'get'>, name: string, entities: PageEntities | null, to?: string) {
  if (to !== undefined) return { id: to, side: await storedDiffSide(store, to) };
  const now = entities?.collections.get(name);
  if (now?.kind !== 'derived') throw new CollectionProblem('COLLECTION_UNKNOWN', `${name} has no version now`);
  return { id: now.version.id, side: derivedDiffSide(now.version) };
}
