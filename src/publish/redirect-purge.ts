import { PREFIX_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { matchingRule, otherSlash, type RedirectRule } from '@foliwake/release-formats/redirects';
import type { Store } from '../store/types.js';
import { readReleaseRedirects } from '../redirects/object.js';
import type { IntentInvalidation } from './db.js';
import type { SiteReleaseRecord } from './records.js';

type Rules = ReadonlyMap<string, RedirectRule>;
const MAX_PATHS = 100;
const SAFE_PATH = /^\/[A-Za-z0-9._~/-]*$/;

/** Both spellings can have negative cache entries, including when an explicit exception disappears. */
function changes(before: Rules, after: Rules): Set<string> | null {
  const paths = new Set<string>();
  for (const source of new Set([...before.keys(), ...after.keys()])) {
    for (const path of [source, otherSlash(source)]) {
      const old = matchingRule(before, path);
      const next = matchingRule(after, path);
      if (old?.status === next?.status && old?.destination === next?.destination && old?.source === next?.source)
        continue;
      // Percent escapes and unsafe BAN arguments may have other spellings at the cache.
      if (!SAFE_PATH.test(path)) return null;
      paths.add(path);
      if (paths.size > MAX_PATHS) return null;
    }
  }
  return paths;
}

/** Extend the existing durable decision before CAS. A rollback can even replace a damaged live object. */
export async function purgeRedirects(
  store: Store,
  scope: IntentInvalidation,
  live: SiteReleaseRecord,
  next: SiteReleaseRecord,
  rules: Rules,
) {
  if (live.redirects?.format === PREFIX_SCHEMA || next.redirects?.format === PREFIX_SCHEMA) {
    // A new page, a new shell or a change of access can change an unbounded set of old addresses.
    const changed = live.content_release !== next.content_release || live.code_release !== next.code_release;
    if (changed || live.redirects?.digest !== next.redirects?.digest) scope.all_mutable = true;
    return;
  }
  if (live.redirects?.digest === next.redirects?.digest) return;
  const old = await readReleaseRedirects(store, '', live).catch(() => undefined);
  const paths = old === undefined ? null : changes(old?.rules ?? new Map(), rules);
  if (paths === null) scope.all_mutable = true;
  else scope.urls = [...new Set([...scope.urls, ...paths])].sort();
}
