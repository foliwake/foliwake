// Site chrome and cache purges (release-formats site-chrome.ts): a page shows the bodies of its header and
// footer fragment pages, composed per request, so a publication that changes a fragment changes every page
// that shows it. Such a publication purges all HTML; one that changes no fragment purges its paths as before.
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';

import type { ContentEntry } from './records.js';

/** One side of a publication: the site's chrome (its code's site.yaml) and the pages of its content. */
export interface ChromeSide {
  chrome: SiteChrome | null;
  entries: Readonly<Record<string, ContentEntry>>;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/**
 * Whether going from `before` to `after`, with `changedPaths` refreshed, changes what pages show around
 * <main>: a different set of fragment pages (a page's override changed, or the site's chrome), or a changed,
 * added or removed fragment page. True means: purge all HTML.
 */
export function chromeChanged(before: ChromeSide, after: ChromeSide, changedPaths: Iterable<string>): boolean {
  const old = fragmentPaths(before.chrome, before.entries);
  const now = fragmentPaths(after.chrome, after.entries);
  if (!sameSet(old, now)) return true;
  return [...changedPaths].some((path) => now.has(path));
}
