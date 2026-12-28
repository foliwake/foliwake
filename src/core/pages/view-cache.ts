// What the Pages answers keep between requests, in this process: the pages of a site as one view, by the
// releases and snapshots it was built from. Release records and snapshots never change once written,
// so a kept view is right for as long as its key names the current ones; nothing is ever invalidated,
// the oldest views are dropped. Kept per runtime: two servers in one process share nothing.
import type { CoreRuntime } from '../runtime.js';

/**
 * Values kept per site: of a view its two releases, the header and footer of its code, its facts and its rows; of
 * `channels.changes` with `detail` the records of the two releases, and the header and footer of live's code.
 */
const VALUES_PER_SITE = 8;

type Entries<T> = Map<string, Promise<T>>;

const kept = new WeakMap<CoreRuntime, Map<string, Entries<unknown>>>();

function entriesOf<T>(runtime: CoreRuntime, site: string): Entries<T> {
  let sites = kept.get(runtime);
  if (!sites) {
    sites = new Map();
    kept.set(runtime, sites);
  }
  let entries = sites.get(site);
  if (!entries) {
    entries = new Map();
    sites.set(site, entries);
  }
  return entries as Entries<T>;
}

function remember<T>(entries: Entries<T>, key: string, value: Promise<T>): void {
  entries.set(key, value);
  while (entries.size > VALUES_PER_SITE) entries.delete(entries.keys().next().value as string);
}

/**
 * The value kept for `key`, or the one `build` gives (kept, the most recent last). Requests that miss
 * together share one build; a build that fails is not kept.
 */
export function keptOr<T>(runtime: CoreRuntime, site: string, key: string, build: () => Promise<T>): Promise<T> {
  const entries = entriesOf<T>(runtime, site);
  const known = entries.get(key);
  if (known) {
    entries.delete(key);
    entries.set(key, known);
    return known;
  }
  const value = build();
  remember(entries, key, value);
  value.catch(() => entries.get(key) === value && entries.delete(key));
  return value;
}

/** Drops what is kept for `key`, so the next request builds it again. */
export function forgetKept(runtime: CoreRuntime, site: string, key: string): void {
  kept.get(runtime)?.get(site)?.delete(key);
}
