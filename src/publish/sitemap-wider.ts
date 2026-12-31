// A rollback may bring back rules or pages that a later release closed on purpose. Its sitemap is wider when it names
// an address that the owner has not agreed to show now; then the rollback waits for a yes to exactly this result
// (sitemap-steps.ts). An ordinary publication or code release does not ask.
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import { type Digest, digestRecord } from '../shared/canonical.js';
import type { ContentEntry, SiteReleaseId } from './records.js';
import { type SitemapBuild, type SitemapSide, sitemapRule } from './sitemap-build.js';

/** The addresses an answer names; the count is always the whole one. */
const EXAMPLES = 20;

/** What a rollback was refused for, and what to give back with the next request to agree to it. */
export interface WiderSitemap {
  count: number;
  /** The first addresses, in order. */
  examples: string[];
  /** Names the live release and the proposed sitemap that were compared: another one of either needs another yes. */
  accept: Digest;
}

/** The release that is live, and the sitemap it has; null: it has none. */
export interface LiveSitemap {
  id: SiteReleaseId;
  entries: Readonly<Record<string, ContentEntry>>;
  sitemap: SitemapSide | null;
}

/** The addresses that pages of live have now, by page: a page that comes back elsewhere is the same page. */
const livePathsOf = ({ entries }: LiveSitemap): Map<string, string> =>
  new Map(Object.entries(entries).map(([path, entry]) => [entry.page_id, path]));

/** The addresses of `build` that live does not show, or that its rules would not. */
export function widerPaths(live: LiveSitemap, proposed: SitemapSide, { paths }: Pick<SitemapBuild, 'paths'>): string[] {
  if (live.sitemap === null) return [...paths];
  const isListed = sitemapRule(live.sitemap);
  const livePaths = livePathsOf(live);
  const isShown = (path: string): boolean => {
    const restored = proposed.entries[path]!;
    if (!isListed(path, live.entries[path] ?? restored)) return false;
    const elsewhere = livePaths.get(restored.page_id);
    return elsewhere === undefined || isListed(elsewhere, live.entries[elsewhere]!);
  };
  return paths.filter((path) => !isShown(path));
}

/** The question a rollback asks; null: its sitemap is not wider. */
export function widerSitemap(live: LiveSitemap, proposed: SitemapSide, build: SitemapBuild): WiderSitemap | null {
  const wider = widerPaths(live, proposed, build);
  if (wider.length === 0) return null;
  return { count: wider.length, examples: wider.slice(0, EXAMPLES), accept: acceptanceOf(live.id, build.entry) };
}

const acceptanceOf = (live: SiteReleaseId, { manifest }: SitemapFilesEntry): Digest => digestRecord({ live, manifest });
