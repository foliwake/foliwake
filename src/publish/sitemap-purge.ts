// What the caches must forget when the sitemap of live changes. Its own answers are never kept (`no-store`). But before
// an address was one of the sitemap, something else answered it, a 404 above all. A cache that keeps that would hide a
// file the index names.
import { SITEMAP_PARTS_LIMIT, sitemapPartPath } from '@foliwake/release-formats/sitemap-setting';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import type { IntentInvalidation } from './db.js';

type Entry = SitemapFilesEntry | undefined;

/** More parts than this are not named one by one: everything that can change is refreshed. */
const NAMED_AT_MOST = 100;

const partsOf = (entry: Entry): number => (entry?.manifest === undefined ? 0 : entry.parts);

/** Adds to the refresh of a live commit what the change from `before` to `after` needs. */
export function purgeSitemap(scope: IntentInvalidation, before: Entry, after: Entry): void {
  // The first sitemap, none any more, or one at another place: other addresses are a sitemap's than before.
  if (before?.target !== after?.target) scope.all_mutable = true;
  const [old, now] = [partsOf(before), partsOf(after)];
  if (scope.all_mutable || after === undefined || old === now) return;
  const [first, last] = [Math.min(old, now) + 1, Math.max(old, now)];
  // A count that no engine writes is damage: it names nothing.
  const isNamed = Number.isInteger(old) && first > 0 && last <= SITEMAP_PARTS_LIMIT && last - first < NAMED_AT_MOST;
  if (!isNamed) {
    scope.all_mutable = true;
    return;
  }
  const parts = Array.from({ length: last - first + 1 }, (_, i) => sitemapPartPath(after.target, first + i));
  scope.urls = [...new Set([...scope.urls, after.target, ...parts])].sort();
}
