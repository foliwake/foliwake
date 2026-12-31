// What the Pages answers keep between requests, in this process: the pages of a site as one view, by the
// releases and snapshots it was built from. Release records and snapshots never change once written,
// so a kept view is right for as long as its key names the current ones; nothing is ever invalidated,
// the values used longest ago are dropped. Kept per runtime: two servers in one process share nothing.
import { KeptValues } from '../../shared/kept-values.js';
import type { CoreRuntime } from '../runtime.js';

/**
 * For all sites of a server together: of a view its two releases, the header and footer of its code, its facts and
 * its rows; of `channels.changes` with `detail` the records of the two releases and the facts of their codes.
 */
const KEPT_BYTES = 256 * 1024 * 1024;

const kept = new WeakMap<CoreRuntime, KeptValues>();

function keptIn(runtime: CoreRuntime): KeptValues {
  const known = kept.get(runtime);
  if (known) return known;
  const values = new KeptValues(KEPT_BYTES);
  kept.set(runtime, values);
  return values;
}

const nameOf = (site: string, key: string): string => `${site}\0${key}`;

/**
 * The value kept for `key`, or the one `build` gives. Requests that miss together share one build; a build that
 * fails is not kept.
 */
export function keptOr<T>(runtime: CoreRuntime, site: string, key: string, build: () => Promise<T>): Promise<T> {
  return keptIn(runtime).valueOf(nameOf(site, key), build);
}

/** Drops what is kept for `key`, so the next request builds it again. */
export function forgetKept(runtime: CoreRuntime, site: string, key: string): void {
  kept.get(runtime)?.forget(nameOf(site, key));
}
