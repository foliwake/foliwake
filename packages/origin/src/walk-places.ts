// How far the walks of a chain have looked for one thing (chain-walks.ts), when they could not finish. Evidence is
// kept for everybody and dropped whole when it is over its budget, and then a long history would be walked from its
// newest release again and again. A place costs three short texts, whatever a release lists, and survives that drop:
// so each request for the same thing goes on below the one before it.
import type { SiteReleaseId } from '@foliwake/versioned-repository/foliwake-records';

import { BoundedMap } from './bounded-map.js';

/**
 * No release from `from` back to the one before `next` has what was looked for. Releases never change, so this stays
 * true whatever is published later: it is no answer, only a reason not to read those releases again.
 */
export interface WalkPlace {
  from: SiteReleaseId;
  next: SiteReleaseId;
}

/** By what is looked for. */
export type WalkPlaces = BoundedMap<WalkPlace>;

/** Things looked for whose place is kept, the latest ones: about 0.6 MiB. */
export const PLACES_KEPT = 1000;

export const createWalkPlaces = (): WalkPlaces => new BoundedMap<WalkPlace>(PLACES_KEPT, () => 1);
