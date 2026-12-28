// Which items of the media catalog a page shows or links on live and in the preview, compared by item, by the number of
// places and, where both sides use an item at the same occurrences, by each place. Occurrences in running text are
// numbered, so an insertion shifts them: which place became which is then not certain, and is not told.
import type { ContentEntry } from '../../publish/records.js';
import { type PageBinding, type PlacesOfItems, type UsesRecords, bindingOf, placesOf } from './item-binding.js';

export interface EntryPair {
  live: ContentEntry;
  preview: ContentEntry;
}

/** `places`: how many places of the page use this version; null: not known. */
export interface VersionPlaces {
  version: number;
  places: number | null;
}

/**
 * `removed`: at no place any more; `added`: at none before; `fewer`, `more`: at another number of places; `replaced`:
 * at the same occurrences, some with another version; `other-versions`: other versions, and which place got which is
 * not certain.
 */
export type ItemChangeKind = 'removed' | 'added' | 'fewer' | 'more' | 'replaced' | 'other-versions';

export interface ItemChange {
  item: string;
  kind: string;
  change: ItemChangeKind;
  live: VersionPlaces[];
  preview: VersionPlaces[];
  /** With `replaced`: at how many occurrences the version is another; else null. */
  replaced: number | null;
}

/** `compared`: every item of the page is told; else only what the versions of whole bindings tell. */
export type ItemsState = 'compared' | 'record-missing' | 'record-unreadable' | 'binding-unreadable';

export interface ItemsCompared {
  state: ItemsState;
  changes: ItemChange[];
}

interface Bindings {
  live: PageBinding;
  preview: PageBinding;
}

function bindingsOf({ live, preview }: EntryPair): Bindings | null {
  const [before, now] = [bindingOf(live, 'live'), bindingOf(preview, 'preview')];
  if (before === null || now === null) return null;
  // One record binds one set of versions: with others beside it, one of the two bindings is wrong.
  const isTorn = before.uses === now.uses && before.versionsDigest !== now.versionsDigest;
  return isTorn ? null : { live: before, preview: now };
}

/** The uses records a comparison of the two needs: none when both name the same, or none at all. */
export function recordsNeeded(pair: EntryPair): string[] {
  const bindings = bindingsOf(pair);
  if (bindings === null || bindings.live.uses === bindings.preview.uses) return [];
  return [bindings.live.uses, bindings.preview.uses].filter((digest) => digest !== null);
}

type Places = ReadonlyMap<string, number>;

const NOWHERE: Places = new Map();

function counted(places: Places): VersionPlaces[] {
  const counts = new Map<number, number>();
  for (const version of places.values()) counts.set(version, (counts.get(version) ?? 0) + 1);
  return [...counts].map(([version, n]) => ({ version, places: n })).sort((a, b) => a.version - b.version);
}

type Told = Pick<ItemChange, 'change' | 'replaced'>;

const told = (change: ItemChangeKind, replaced: number | null = null): Told => ({ change, replaced });

/** At how many occurrences the version is another; null when the two sides use the item at different ones. */
function replacedAt(live: Places, preview: Places): number | null {
  if (![...live.keys()].every((occ) => preview.has(occ))) return null;
  return [...live].filter(([occ, version]) => preview.get(occ) !== version).length;
}

function placedChange(live: Places, preview: Places): Told | null {
  if (preview.size === 0) return told('removed');
  if (live.size === 0) return told('added');
  if (live.size !== preview.size) return told(preview.size < live.size ? 'fewer' : 'more');
  const replaced = replacedAt(live, preview);
  if (replaced !== null) return replaced === 0 ? null : told('replaced', replaced);
  const isSame = JSON.stringify(counted(live)) === JSON.stringify(counted(preview));
  return isSame ? null : told('other-versions');
}

function placedChanges(bindings: Bindings, live: PlacesOfItems, preview: PlacesOfItems): ItemChange[] {
  const changes: ItemChange[] = [];
  for (const [item, kind] of kindsOf(bindings)) {
    const [before, now] = [live.get(item) ?? NOWHERE, preview.get(item) ?? NOWHERE];
    const change = placedChange(before, now);
    if (change !== null) changes.push({ item, kind, ...change, live: counted(before), preview: counted(now) });
  }
  return changes;
}

type Versions = ReadonlySet<number>;

const NO_VERSION: Versions = new Set();

const uncounted = (versions: Versions): VersionPlaces[] =>
  [...versions].sort((a, b) => a - b).map((version) => ({ version, places: null }));

/** What the lists of versions tell alone. Equal lists tell nothing: the numbers of places may differ. */
function versionsChange(live: Versions, preview: Versions): Told | null {
  if (preview.size === 0) return told('removed');
  if (live.size === 0) return told('added');
  const isSame = live.size === preview.size && [...live].every((version) => preview.has(version));
  return isSame ? null : told('other-versions');
}

function versionsChanges({ live, preview }: Bindings): ItemChange[] {
  const changes: ItemChange[] = [];
  for (const [item, kind] of kindsOf({ live, preview })) {
    const before = live.items.get(item)?.versions ?? NO_VERSION;
    const now = preview.items.get(item)?.versions ?? NO_VERSION;
    const change = versionsChange(before, now);
    if (change !== null) changes.push({ item, kind, ...change, live: uncounted(before), preview: uncounted(now) });
  }
  return changes;
}

/** Every item of the two sides with its kind, by ID. */
const kindsOf = ({ live, preview }: Bindings): Array<[string, string]> =>
  [...new Map([...live.items, ...preview.items])]
    .map(([item, { kind }]): [string, string] => [item, kind])
    .sort(([a], [b]) => (a < b ? -1 : 1));

/** The items of a page on live against those in the preview; `records`: at least those `recordsNeeded` names. */
export function compareItems(pair: EntryPair, records: UsesRecords): ItemsCompared {
  const bindings = bindingsOf(pair);
  if (bindings === null) return { state: 'binding-unreadable', changes: [] };
  if (bindings.live.uses === bindings.preview.uses) return { state: 'compared', changes: [] };
  const live = placesOf(pair.live, bindings.live, records);
  const preview = placesOf(pair.preview, bindings.preview, records);
  if (live.state !== 'compared') return { state: live.state, changes: versionsChanges(bindings) };
  if (preview.state !== 'compared') return { state: preview.state, changes: versionsChanges(bindings) };
  return { state: 'compared', changes: placedChanges(bindings, live.places, preview.places) };
}
