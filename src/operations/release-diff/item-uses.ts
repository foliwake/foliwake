// Which items of the media catalog a page shows or links on live and in the preview (docs/contracts/media-catalog.md
// §7.1), compared by item and by the number of places. The versions come from the page's entry; how often each is used
// is only in its uses record. A record that is gone or damaged leaves the numbers unknown: they are null then, never 0.
import { bindingsOf } from '../../bindings/records.js';
import { usesKey } from '../../bindings/store.js';
import { type Reference, bindsTheSame, boundVersion, referencesIn } from '../../inspect/bound-versions.js';
import type { Channel, ContentEntry } from '../../publish/records.js';
import { mapBounded } from '../../shared/bounded.js';
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';

/** How many uses records are read at once. */
const RECORDS_AT_ONCE = 8;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A page's entry, and the channel it was read from. */
export interface ChannelEntry {
  channel: Channel;
  entry: ContentEntry;
}

export interface EntryPair {
  live: ContentEntry;
  preview: ContentEntry;
}

export type UsesRead = { state: 'read'; references: Reference[] } | { state: 'missing' } | { state: 'unreadable' };

/** The uses records of one answer, by digest. */
export type UsesRecords = ReadonlyMap<string, UsesRead>;

/** `places`: how many places of the page use this version; null: not known. */
export interface VersionPlaces {
  version: number;
  places: number | null;
}

/**
 * `removed`: at no place any more; `added`: at none before; `fewer`, `more`: at another number of places; `replaced`:
 * at as many places, some with another version; `other-versions`: the versions differ and the places are not known.
 */
export type ItemChangeKind = 'removed' | 'added' | 'fewer' | 'more' | 'replaced' | 'other-versions';

export interface ItemChange {
  item: string;
  kind: string;
  change: ItemChangeKind;
  live: VersionPlaces[];
  preview: VersionPlaces[];
  /** The places that kept the item and got another version of it; null: not known. */
  replaced: number | null;
}

/** `compared`: every item of the page is told; else only what the versions of the entries tell without the record. */
export type ItemsState = 'compared' | 'record-missing' | 'record-unreadable';

export interface ItemsCompared {
  state: ItemsState;
  changes: ItemChange[];
}

/** The versions of one item on a page, with the number of places of each. */
interface ItemOnPage {
  kind: string;
  versions: Map<number, number | null>;
}

type ItemsOnPage = Map<string, ItemOnPage>;

const usesOf = (entry: ContentEntry): string | null => bindingsOf(entry.metadata).assets?.uses ?? null;

/** The uses records a comparison of the two needs: none when both name the same, or none at all. */
export function recordsNeeded({ live, preview }: EntryPair): string[] {
  const [before, now] = [usesOf(live), usesOf(preview)];
  return before === now ? [] : [before, now].filter((digest) => digest !== null);
}

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

async function readRecord(store: Pick<Store, 'get'>, digest: string): Promise<UsesRead> {
  if (!DIGEST.test(digest)) return { state: 'unreadable' };
  const object = await store.get(usesKey('assets', digest as Digest));
  if (object.status !== 'ok') return { state: 'missing' };
  const references = referencesIn({ body: object.body, value: parsed(object.body) }, digest as Digest);
  return references === null ? { state: 'unreadable' } : { state: 'read', references };
}

/** Reads each record once, a few at a time. A store that does not answer fails the whole: that is no missing record. */
export async function readUsesRecords(store: Pick<Store, 'get'>, digests: Iterable<string>): Promise<UsesRecords> {
  const wanted = [...new Set(digests)];
  const read = await mapBounded(wanted, RECORDS_AT_ONCE, (digest) => readRecord(store, digest));
  return new Map(wanted.map((digest, at) => [digest, read[at]!]));
}

/** The items an entry binds, their places not counted; null when its list of versions cannot be read. */
function itemsBound({ channel, entry }: ChannelEntry): ItemsOnPage | null {
  const items: ItemsOnPage = new Map();
  const versions = bindingsOf(entry.metadata).assets?.versions ?? {};
  for (const [name, value] of Object.entries(versions)) {
    const bound = boundVersion(name, value, channel);
    if (bound === null) return null;
    const { id, kind, version } = bound.item;
    const item = items.get(id) ?? { kind, versions: new Map<number, number | null>() };
    item.versions.set(version, null);
    items.set(id, item);
  }
  return items;
}

function withPlaces(items: ItemsOnPage, references: readonly Reference[]): void {
  for (const { to } of references) {
    const [id, version] = to.split('@') as [string, string];
    const { versions } = items.get(id)!;
    versions.set(Number(version), (versions.get(Number(version)) ?? 0) + 1);
  }
}

interface SideItems {
  state: ItemsState;
  items: ItemsOnPage;
}

function itemsOn(side: ChannelEntry, records: UsesRecords): SideItems {
  const items = itemsBound(side);
  if (items === null) return { state: 'record-unreadable', items: new Map() };
  const digest = usesOf(side.entry);
  if (digest === null) return { state: 'compared', items };
  const record = records.get(digest);
  if (record === undefined || record.state === 'missing') return { state: 'record-missing', items };
  if (record.state === 'unreadable') return { state: 'record-unreadable', items };
  if (!bindsTheSame(side.entry, record.references)) return { state: 'record-unreadable', items };
  withPlaces(items, record.references);
  return { state: 'compared', items };
}

type Versions = ReadonlyMap<number, number | null>;

const NONE: Versions = new Map();

const listed = (versions: Versions, isCounted: boolean): VersionPlaces[] =>
  [...versions]
    .map(([version, places]) => ({ version, places: isCounted ? places : null }))
    .sort((a, b) => a.version - b.version);

const total = (versions: Versions): number => [...versions.values()].reduce<number>((sum, n) => sum + (n ?? 0), 0);

/** The places of `versions` that `others` does not have with the same version. */
function placesNotIn(versions: Versions, others: Versions): number {
  let places = 0;
  for (const [version, n] of versions) places += Math.max(0, (n ?? 0) - (others.get(version) ?? 0));
  return places;
}

type Told = Pick<ItemChange, 'change' | 'replaced'>;

function countedChange(live: Versions, preview: Versions): Told | null {
  const [gone, come] = [placesNotIn(live, preview), placesNotIn(preview, live)];
  if (gone === 0 && come === 0) return null;
  const replaced = Math.min(gone, come);
  if (preview.size === 0) return { change: 'removed', replaced };
  if (live.size === 0) return { change: 'added', replaced };
  const [before, now] = [total(live), total(preview)];
  if (before === now) return { change: 'replaced', replaced };
  return { change: now < before ? 'fewer' : 'more', replaced };
}

/** What the lists of versions tell alone. Equal lists tell nothing: the numbers of places may differ. */
function uncountedChange(live: Versions, preview: Versions): Told | null {
  if (preview.size === 0) return { change: 'removed', replaced: null };
  if (live.size === 0) return { change: 'added', replaced: null };
  const isSame = live.size === preview.size && [...live.keys()].every((version) => preview.has(version));
  return isSame ? null : { change: 'other-versions', replaced: null };
}

function stateOf(live: SideItems, preview: SideItems): ItemsState {
  return live.state === 'compared' ? preview.state : live.state;
}

/** Whether the versions of a side can be told: an entry whose own list is damaged tells of no item. */
const isListed = (side: ChannelEntry): boolean => itemsBound(side) !== null;

function changesOf(live: ItemsOnPage, preview: ItemsOnPage, isCounted: boolean): ItemChange[] {
  const changes: ItemChange[] = [];
  for (const item of [...new Set([...live.keys(), ...preview.keys()])].sort()) {
    const [before, now] = [live.get(item), preview.get(item)];
    const [was, is] = [before?.versions ?? NONE, now?.versions ?? NONE];
    const told = isCounted ? countedChange(was, is) : uncountedChange(was, is);
    if (told === null) continue;
    const { kind } = (now ?? before)!;
    changes.push({ item, kind, ...told, live: listed(was, isCounted), preview: listed(is, isCounted) });
  }
  return changes;
}

/** The items of a page on live against those in the preview; `records`: at least those `recordsNeeded` names. */
export function compareItems({ live, preview }: EntryPair, records: UsesRecords): ItemsCompared {
  if (usesOf(live) === usesOf(preview)) return { state: 'compared', changes: [] };
  const sides = [
    { channel: 'live', entry: live },
    { channel: 'preview', entry: preview },
  ] as const satisfies readonly ChannelEntry[];
  const [before, now] = [itemsOn(sides[0], records), itemsOn(sides[1], records)];
  const state = stateOf(before, now);
  if (!sides.every(isListed)) return { state, changes: [] };
  return { state, changes: changesOf(before.items, now.items, state === 'compared') };
}
