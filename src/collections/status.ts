// `foliwake collection status` (docs/contracts/structured-content.md §6.6, §6.9): for a channel of the site, each
// collection's version derived now against the versions its pages are bound to, the pages marked "data updated" and
// how the marking went. What leaves this module is sanitized (P7): pages by ID and path, a reference by its
// collection and the hash of its scope and key (`events:#1a2b…`), never a key or a value, also for removed entities.
import { entityHash, type EntityUse } from '@foliwake/tabular-core';

import type { UsageOrigin } from '../bindings/usage-cache.js';
import { readUses } from '../bindings/store.js';
import type { Store } from '../store/types.js';
import {
  type Channel,
  type ChannelEntries,
  type ChannelEntry,
  channelMarks,
  readChannelEntries,
} from './channel-marks.js';
import type { DataUpdate } from './data-updated.js';
import { type LookupChange, lookupChanges, type Lookups } from './lookup-changes.js';
import type { PageEntities } from './page-entities.js';
import type { CollectionReading } from './reading.js';
import type { PinnedSnapshots } from './table-source.js';

/** A collection now, and the versions the channel's pages are bound to. */
export interface CollectionState {
  name: string;
  /** The version derived now; null with `problem` when it cannot be derived. */
  now: { version: string; count: number } | null;
  problem: { code: string; message: string } | null;
  /** Bound version → how many pages are bound to it, most first. */
  bound: Array<{ version: string; pages: number }>;
}

/** A marked page, its references as `<collection>:#<hash of scope and key>`. */
export interface MarkedPage {
  id: string;
  path: string;
  changed: string[];
  removed: string[];
  unavailable: string[];
}

export interface CollectionStatus {
  channel: Channel;
  siteRelease: string;
  code: string | null;
  collections: CollectionState[];
  /** Pages with a binding, pages compared use by use, the marked ones and those whose usage is unknown. */
  pages: { bound: number; compared: number; marked: MarkedPage[]; unknown: Array<{ id: string; path: string }> };
  /** The lookups of the channel's release, and what waits in those of a preview. */
  lookups: { current: Lookups; changes: LookupChange[] };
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

export function collectionsOf(channel: ChannelEntries, entities: PageEntities | null): CollectionState[] {
  const bound = boundCounts(channel);
  const names = new Set([...(entities?.collections.keys() ?? []), ...bound.keys()]);
  return [...names].sort().map((name) => stateOf(name, entities, bound.get(name)));
}

/** A reference as written (`events:qld-1859`) as a report names it: `events:#<hash of its scope and key>`. */
function hashed(as: string, scopes: ReadonlyMap<string, string>): string {
  const colon = as.indexOf(':');
  const key = as.slice(colon + 1);
  return `${as.slice(0, colon)}:${entityHash({ scope: scopes.get(as) ?? '', key })}`;
}

/** The scope each parent reference of a page resolved in, read from its uses record. */
async function scopesOf(store: Pick<Store, 'get'>, entry: ChannelEntry): Promise<Map<string, string>> {
  const bytes = await readUses(store, 'entities', entry.metadata.entities!.uses as `sha256:${string}`);
  const uses = bytes === null ? [] : (JSON.parse(Buffer.from(bytes).toString('utf8')) as { uses: EntityUse[] }).uses;
  return new Map(uses.filter((use) => use.via === undefined).map((use) => [use.as, use.scope]));
}

async function markedPage(store: Pick<Store, 'get'>, entry: ChannelEntry, update: DataUpdate): Promise<MarkedPage> {
  const scopes = await scopesOf(store, entry);
  const names = (refs: string[]) => refs.map((as) => hashed(as, scopes));
  const { changed, removed, unavailable } = update;
  return {
    id: entry.page_id,
    path: entry.path,
    changed: names(changed),
    removed: names(removed),
    unavailable: names(unavailable),
  };
}

async function markedPages(store: Pick<Store, 'get'>, entries: ChannelEntries, marked: Map<string, DataUpdate>) {
  const byId = new Map(entries.entries.map((entry) => [entry.page_id, entry]));
  const pages: MarkedPage[] = [];
  for (const [id, update] of marked) pages.push(await markedPage(store, byId.get(id)!, update));
  return pages.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Live is read only for a preview with a lookup. */
async function waitingLookups(store: Pick<Store, 'get'>, { channel, lookups }: ChannelEntries) {
  if (channel === 'live' || Object.keys(lookups).length === 0) return [];
  const live = await readChannelEntries(store, 'live');
  return lookupChanges(store, live?.lookups ?? {}, lookups);
}

/**
 * The status of `channel`; null when it has no release. `reading`: null on a site without the setting; `pinned`:
 * the snapshots to read the tables of (null: the selections now).
 */
export async function collectionStatus(
  reading: CollectionReading | null,
  store: Pick<Store, 'get' | 'putCreateOnly'> & Partial<Pick<Store, 'head'>>,
  channel: Channel,
  pinned: PinnedSnapshots | null = null,
): Promise<CollectionStatus | null> {
  const entries = await readChannelEntries(store, channel);
  if (entries === null) return null;
  const started = performance.now();
  const marks = await channelMarks(reading, store, entries, pinned);
  const markingMs = Math.round(performance.now() - started);
  const pathOf = new Map(entries.entries.map((entry) => [entry.page_id, entry.path]));
  const marking = marks.marking;
  const marked = await markedPages(store, entries, marking?.marked ?? new Map());
  const unknown = (marking?.unknown ?? []).map((id) => ({ id, path: pathOf.get(id)! }));
  const pages = { bound: marking?.bound ?? 0, compared: marking?.compared ?? 0, marked, unknown };
  const base = { channel, siteRelease: entries.siteRelease, code: entries.code };
  const usage = { origin: marks.usageOrigin, markingMs };
  const lookups = { current: entries.lookups, changes: await waitingLookups(store, entries) };
  return { ...base, collections: collectionsOf(entries, marks.entities), pages, lookups, usage };
}
