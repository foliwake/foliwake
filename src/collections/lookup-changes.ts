// What waits in the lookups of a preview (docs/contracts/releases-delivery.md §3.10): for each one, the records that
// publishing it adds, removes and changes, and whether anything public changes at all. Two versions are compared
// through their stored indexes, never their rows. A record is named by its key and scope, which a lookup makes public.
import { type DiffSide, diffVersions, type EntityId } from '@foliwake/tabular-core';
import type { SiteReleaseLookup } from '@foliwake/versioned-repository/foliwake-records';

import { ownValue } from '../shared/own-value.js';
import type { Store } from '../store/types.js';
import { storedDiffSide } from './stored-versions.js';

export type Lookups = Readonly<Record<string, SiteReleaseLookup>>;

export interface LookupChange {
  name: string;
  target: string;
  /** The version of each channel; null: it has none. */
  live: string | null;
  preview: string | null;
  /** False: only private fields differ, and an app sees no difference. */
  isPublic: boolean;
  /** The records by key and scope (`""` without scopes); empty when the rules differ and every record may. */
  added: EntityId[];
  removed: EntityId[];
  changed: EntityId[];
}

const NOTHING: DiffSide = { record: { rules: '', keyed: true, listing: '', count: 0 }, index: [] };

/** What publishing `preview` in place of `live` changes in one lookup. */
export async function lookupChange(
  store: Pick<Store, 'get'>,
  name: string,
  live: SiteReleaseLookup | undefined,
  preview: SiteReleaseLookup,
): Promise<LookupChange> {
  const side = (entry: SiteReleaseLookup | undefined) =>
    entry?.source === undefined ? NOTHING : storedDiffSide(store, entry.source);
  const { added, removed, changed } = diffVersions(await side(live), await side(preview));
  const versions = { live: live?.version ?? null, preview: preview.version ?? null };
  const isPublic = versions.live !== versions.preview;
  return { name, target: preview.target, ...versions, isPublic, added, removed, changed };
}

/** The lookups that publishing this preview would change, by name; one that the preview has no version of is none. */
export function waitingLookups(live: Lookups, preview: Lookups): [string, SiteReleaseLookup][] {
  return Object.entries(preview).filter(
    ([name, { source, version }]) =>
      source !== undefined && (source !== ownValue(live, name)?.source || version !== ownValue(live, name)?.version),
  );
}

export async function lookupChanges(store: Pick<Store, 'get'>, live: Lookups, preview: Lookups) {
  const waiting = waitingLookups(live, preview);
  return Promise.all(waiting.map(([name, entry]) => lookupChange(store, name, ownValue(live, name), entry)));
}
