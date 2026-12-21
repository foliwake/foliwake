// Which pages of a channel are "data updated" (structured-content.md §6.6, §6.9), without reading a page body. The
// bound pages are grouped by the version of each collection they are bound to; a group whose version differs from
// the one derived now is diffed against it through the two indexes, and the usage index names the pages that use a
// changed or removed entity, or the whole collection. Only those candidates are compared use by use with
// `pageDataUpdated`, so a changed field that no page reads marks nothing, and an unrelated page is never read.
// A picture is not in a collection version: the code a release was compiled with may ship another picture at the same
// path. So every page of a collection whose display shows a picture is compared, whatever the versions say: equal,
// or different for another row (a `ref` target's collection is bound by the page too, so its pictures count).
import { diffVersions, displayFields, type VersionDiff } from '@foliwake/tabular-core';

import { boundedMap, pagesUsing, pagesUsingWhole, type UsageIndex, USAGE_CONCURRENCY } from '../bindings/usage.js';
import type { Store } from '../store/types.js';
import { type DataUpdate, pageDataUpdated } from './data-updated.js';
import { entityKey } from './entity-usage.js';
import type { PageEntities } from './page-entities.js';
import { derivedDiffSide, storedDiffSide, VersionUnavailable } from './stored-versions.js';

/** An entry as far as marking goes. */
export interface MarkEntry {
  page_id: string;
  metadata: { lang?: string; entities?: { versions: Record<string, string>; uses: string } };
}

export interface Marking {
  /** Pages with an entity binding. */
  bound: number;
  /** Pages compared use by use. */
  compared: number;
  /** The marked pages and what changed for each. */
  marked: Map<string, DataUpdate>;
  /** Pages whose uses record the store does not have: whether they changed is unknown. Sorted. */
  unknown: string[];
}

/** The pages bound to one version of one collection. */
interface Group {
  name: string;
  version: string;
  pages: Set<string>;
}

function groupsOf(entries: readonly MarkEntry[]): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    for (const [name, version] of Object.entries(entry.metadata.entities?.versions ?? {})) {
      const id = `${name}\n${version}`;
      if (!groups.has(id)) groups.set(id, { name, version, pages: new Set() });
      groups.get(id)!.pages.add(entry.page_id);
    }
  }
  return [...groups.values()];
}

/**
 * The diff of a bound version against the one derived now; 'same' when nothing the pages show can differ; null when
 * it cannot be told from the versions (every page of the group is compared).
 */
type Diffs = (group: Group) => Promise<VersionDiff | null | 'same'>;

/** The collections whose display shows a picture (a `file` field). */
function pictureCollections(entities: PageEntities): Set<string> {
  const names = new Set<string>();
  for (const [name, item] of entities.collections) {
    if (item.kind !== 'derived' || !item.model.display) continue;
    const shown = new Set(displayFields(item.model.display));
    if (item.model.fields.some((field) => field.type === 'file' && shown.has(field.name))) names.add(name);
  }
  return names;
}

function differ(store: Pick<Store, 'get'>, entities: PageEntities): Diffs {
  const sides = new Map<string, ReturnType<typeof storedDiffSide>>();
  const pictures = pictureCollections(entities);
  return async ({ name, version }) => {
    const now = entities.collections.get(name);
    if (now?.kind !== 'derived' || pictures.has(name)) return null;
    if (now.version.id === version) return 'same';
    if (!sides.has(version)) sides.set(version, storedDiffSide(store, version));
    try {
      return diffVersions(await sides.get(version)!, derivedDiffSide(now.version));
    } catch (error) {
      if (error instanceof VersionUnavailable) return null;
      throw error;
    }
  };
}

/** The pages of a group whose uses may differ under `diff`. */
function touched(group: Group, diff: VersionDiff, usage: UsageIndex): string[] {
  if (diff.rules || !diff.keyed) return [...group.pages];
  const pages = diff.equal ? [] : [...pagesUsingWhole(usage, group.name)];
  for (const { scope, key } of [...diff.removed, ...diff.changed]) {
    pages.push(...pagesUsing(usage, group.name, entityKey(scope, key)));
  }
  return pages.filter((page) => group.pages.has(page));
}

async function candidatesOf(groups: Group[], diffs: Diffs, usage: UsageIndex): Promise<Set<string>> {
  const candidates = new Set<string>();
  for (const group of groups) {
    const diff = await diffs(group);
    if (diff === 'same') continue;
    for (const page of diff === null ? group.pages : touched(group, diff, usage)) candidates.add(page);
  }
  return candidates;
}

/**
 * The "data updated" pages among `entries` (the entries of `usage`'s site release), against `entities` derived now
 * for the compiling code.
 */
export async function markPages(
  store: Pick<Store, 'get'>,
  entries: readonly MarkEntry[],
  entities: PageEntities,
  usage: UsageIndex,
): Promise<Marking> {
  const bound = entries.filter((entry) => entry.metadata.entities !== undefined);
  const unknown = new Set(usage.unknown);
  const candidates = await candidatesOf(groupsOf(bound), differ(store, entities), usage);
  const compared = bound.filter((entry) => candidates.has(entry.page_id) && !unknown.has(entry.page_id));
  const updates = await boundedMap(compared, USAGE_CONCURRENCY, (entry) => pageDataUpdated(store, entry, entities));
  const marked = new Map<string, DataUpdate>();
  for (const [entry, update] of updates) {
    if (update === null) unknown.add(entry.page_id);
    else if (update.updated) marked.set(entry.page_id, update);
  }
  return { bound: bound.length, compared: compared.length, marked, unknown: [...unknown].sort() };
}
