// What the caches must forget when the sitemap of live changes. Its own answers are never kept (`no-store`); but an
// address that is no file of a sitemap yet may have been answered by something else before, a 404 above all, and a cache
// that keeps that would hide a file the index names.
import { sitemapRoutes } from '@foliwake/release-formats/sitemap-files';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import type { IntentInvalidation } from './db.js';

type Entry = SitemapFilesEntry | undefined;

/** More addresses than this are not named one by one: everything that can change is refreshed. */
const NAMED_AT_MOST = 100;

const partsOf = (entry: Entry): number => (entry?.manifest === undefined ? 0 : entry.parts);

/** Adds to the refresh of a live commit what the change from `before` to `after` needs. */
export function purgeSitemap(scope: IntentInvalidation, before: Entry, after: Entry): void {
  // The first sitemap, none any more, or one at another place: other addresses are a sitemap's than before.
  if (before?.target !== after?.target) scope.all_mutable = true;
  const [old, now] = [partsOf(before), partsOf(after)];
  if (scope.all_mutable || after === undefined || old === now) return;
  const [target, ...parts] = sitemapRoutes(after.target, Math.max(old, now));
  const changed = [target!, ...parts.slice(Math.min(old, now))];
  if (changed.length > NAMED_AT_MOST) scope.all_mutable = true;
  else scope.urls = [...new Set([...scope.urls, ...changed])].sort();
}
