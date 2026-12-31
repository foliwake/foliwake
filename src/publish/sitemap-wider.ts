// A rollback may bring back rules or pages that a later release closed on purpose. Its sitemap is wider when it names
// an address that the owner has not agreed to show now; then the rollback waits for a yes to exactly this result
// (sitemap-steps.ts). An ordinary publication or code release does not ask.
import { type Digest, digestRecord } from '../shared/canonical.js';
import type { ContentEntry, SiteReleaseId, SiteReleaseRecord } from './records.js';
import { type SitemapBuild, type SitemapSide, sitemapRule } from './sitemap-build.js';

/** The addresses an answer names; the count is always the whole one. */
const EXAMPLES = 20;

/** What a rollback was refused for, and what to give back with the next request to agree to it. */
export interface WiderSitemap {
  count: number;
  /** The first addresses, in order. */
  examples: string[];
  /** Names what was compared, the live release and the whole result: anything else needs another yes. */
  accept: Digest;
}

/** The release that is live, and the sitemap that anybody can read there; null: there is none. */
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
export function widerSitemap(
  live: LiveSitemap,
  release: Pick<SiteReleaseRecord, 'content_release' | 'code_release'>,
  proposed: SitemapSide,
  build: SitemapBuild,
): WiderSitemap | null {
  const wider = widerPaths(live, proposed, build);
  if (wider.length === 0) return null;
  // The files alone would not do: two releases can have the same addresses for other pages.
  const accept = digestRecord({
    live: live.id,
    content: release.content_release,
    code: release.code_release,
    manifest: build.manifest.digest,
    wider,
  });
  return { count: wider.length, examples: wider.slice(0, EXAMPLES), accept };
}
