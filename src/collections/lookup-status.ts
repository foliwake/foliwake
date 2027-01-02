// The lookups of a site as its status and the changes of its preview tell them (docs/contracts/releases-delivery.md
// §3.10): what is current, how many versions there are, and the records that wait in the preview. A record is named by
// its key and scope, as its address has it; no value is told.
import type { EntityId } from '@foliwake/tabular-core';
import { isWithdrawn, type LookupHistory, parseLookupHistory } from '@foliwake/release-formats/lookup-history';
import {
  lookupHistoryKey,
  lookupSummary,
  type LookupVersionId,
  lookupVersionKey,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';
import type { SiteReleaseLookup, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';

import { ownValue } from '../shared/own-value.js';
import type { Store } from '../store/types.js';
import { type LookupChange, lookupChange, waitingLookups } from './lookup-changes.js';
import { VersionUnavailable } from './stored-versions.js';

type Reads = Pick<Store, 'get'>;
type Release = Pick<SiteReleaseRecord, 'lookups'> | null;

const KEYS_TOLD = 50;

/** Records as `<scope>/<key>` or `<key>`: their number, and the first of them. */
export interface ToldRecords {
  count: number;
  keys: string[];
}

/** What publishing the preview would change in one lookup. */
export interface WaitingCollection extends Omit<LookupChange, 'added' | 'removed' | 'changed'> {
  /** The version of the preview was withdrawn on live, so it cannot be published. */
  isWithdrawn: boolean;
  /** Null, as the two below: the stored versions cannot be read. */
  added: ToldRecords | null;
  removed: ToldRecords | null;
  changed: ToldRecords | null;
}

export interface CollectionOfSite {
  name: string;
  target: string;
  version: string | null;
  /** Of live; null: nothing is current, or the stored objects cannot be read. */
  count: number | null;
  versions: number | null;
  withdrawn: number | null;
  waiting: WaitingCollection | null;
}

const nameOf = ({ scope, key }: EntityId) => (scope === '' ? key : `${scope}/${key}`);

const told = (ids: readonly EntityId[]): ToldRecords => ({
  count: ids.length,
  keys: ids.slice(0, KEYS_TOLD).map(nameOf),
});

async function historyOf(store: Reads, name: string, entry: SiteReleaseLookup | undefined) {
  if (entry?.history === undefined) return null;
  const object = await store.get(lookupHistoryKey(entry.history));
  return object.status === 'ok' ? parseLookupHistory(object.body, name) : null;
}

async function countOf(store: Reads, { version: id }: SiteReleaseLookup): Promise<number | null> {
  if (id === undefined) return null;
  const object = await store.get(lookupVersionKey(id));
  const version = object.status === 'ok' ? parseLookupVersion(object.body) : null;
  return version === null ? null : lookupSummary(id, version).count;
}

const isGone = (history: LookupHistory | null, version: LookupVersionId | undefined): boolean =>
  history !== null && version !== undefined && isWithdrawn(history, version);

/** A stored version that cannot be read takes the records from the answer, never the whole answer. */
async function waitingCollection(
  store: Reads,
  name: string,
  live: SiteReleaseLookup | undefined,
  preview: SiteReleaseLookup,
): Promise<WaitingCollection> {
  const { target, version } = preview;
  const gone = isGone(await historyOf(store, name, live), version);
  try {
    const { added, removed, changed, ...facts } = await lookupChange(store, name, live, preview);
    return { ...facts, isWithdrawn: gone, added: told(added), removed: told(removed), changed: told(changed) };
  } catch (error) {
    if (!(error instanceof VersionUnavailable)) throw error;
    const versions = { live: live?.version ?? null, preview: version ?? null };
    const isPublic = versions.live !== versions.preview;
    return { name, target, ...versions, isPublic, isWithdrawn: gone, added: null, removed: null, changed: null };
  }
}

/** What waits in the lookups of a preview. Nothing is read where there are none. */
export async function waitingCollections(store: Reads, live: Release, preview: Release): Promise<WaitingCollection[]> {
  const current = live?.lookups ?? {};
  const waiting = waitingLookups(current, preview?.lookups ?? {});
  return Promise.all(waiting.map(([name, entry]) => waitingCollection(store, name, ownValue(current, name), entry)));
}

/** Every lookup of live and those that only the preview has. Nothing is read where there are none. */
export async function collectionsOfSite(store: Reads, live: Release, preview: Release): Promise<CollectionOfSite[]> {
  const waiting = await waitingCollections(store, live, preview);
  const onlyInPreview = waiting.filter(({ name }) => ownValue(live?.lookups, name) === undefined);
  const entries: [string, SiteReleaseLookup][] = [
    ...Object.entries(live?.lookups ?? {}),
    ...onlyInPreview.map(({ name, target }): [string, SiteReleaseLookup] => [name, { target }]),
  ];
  return Promise.all(
    entries.map(async ([name, entry]) => {
      const history = await historyOf(store, name, entry);
      const unknown = entry.history === undefined ? 0 : null;
      return {
        name,
        target: entry.target,
        version: entry.version ?? null,
        count: await countOf(store, entry),
        versions: history?.versions.length ?? unknown,
        withdrawn: history?.withdrawn.length ?? unknown,
        waiting: waiting.find((change) => change.name === name) ?? null,
      };
    }),
  );
}
