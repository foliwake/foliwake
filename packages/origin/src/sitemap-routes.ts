// Serving the sitemap of site.yaml on live: its index and its parts (docs/contracts/releases-delivery.md §3.7). Every
// answer is decided anew from the reference of live (public-sitemap.ts), and no cache may keep one, a 404 neither: a
// page that is closed or unpublished is out of the sitemap from the next request on, and a new part is there at once.
import { type Digest, hexOf } from '@foliwake/versioned-repository/canonical';
import type { SiteRefRecord, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import { ACCESS_FILE } from '@foliwake/release-formats/access';

import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { readSitemap } from './index-reads.js';
import { type SitemapReads, ownsSitemapAddress, publicSitemapFile } from './public-sitemap.js';
import { readCodeRelease, readObject, readSiteRelease } from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, ifNoneMatchHits, send } from './responses.js';

const XML_HEADERS = {
  'Content-Type': 'application/xml; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function readsOf(state: HandlerState): SitemapReads {
  const object = async (key: string) => {
    const found = await readObject(state, key);
    return found.status === 'ok' ? found.body : null;
  };
  return {
    codeFiles: async (codeRelease) => (await readCodeRelease(state, codeRelease)).files,
    accessFile: (codeRelease) => object(`code/${codeRelease}/${ACCESS_FILE}`),
    object,
    closedWithoutRules: state.access !== null,
    liveOrigin: state.liveUrl,
  };
}

/** Says once for a release why its sitemap is not shown: it is asked for again and again. */
function logRefusal(state: HandlerState, { site_release: release }: SiteRefRecord, problem: string): void {
  if (state.sitemaps.refused === release) return;
  state.sitemaps.refused = release;
  state.log(`[origin] the sitemap of ${release} is not shown: ${problem}`);
}

async function serveFile(state: HandlerState, exchange: Exchange, digest: Digest, generation: number): Promise<void> {
  const bytes = await readSitemap(state, digest);
  const etag = `"s2-${hexOf(digest)}"`;
  const headers = { ...XML_HEADERS, ETag: etag, 'X-Site-Generation': String(generation) };
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) return send(state, exchange, 304, headers, '');
  send(state, exchange, 200, { ...headers, 'Content-Length': bytes.length }, bytes);
}

/** The one place where a decision becomes an answer; `broken` is thrown, and answered as every 503. */
async function serveSitemapAddress(
  state: HandlerState,
  exchange: Exchange,
  route: string,
  { siteRef, release }: { siteRef: SiteRefRecord; release: SiteReleaseRecord },
): Promise<void> {
  const decision = await publicSitemapFile(release, route, readsOf(state));
  if (decision.status === 'file') return serveFile(state, exchange, decision.digest, siteRef.generation);
  if (decision.status === 'broken')
    throw new Unavailable(`the sitemap of ${siteRef.site_release}: ${decision.problem}`);
  if (decision.status === 'closed') logRefusal(state, siteRef, decision.problem);
  send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
}

/**
 * Answers any address of the sitemap of a site that asks for one, before a cache is looked at or written. False: the
 * site that is live does not ask, or the address is none of its sitemap.
 */
export async function answeredSitemap(
  state: HandlerState,
  exchange: Exchange,
  route: string,
  siteRef: SiteRefRecord,
): Promise<boolean> {
  const release = await readSiteRelease(state, siteRef.site_release);
  if (!ownsSitemapAddress(release, route)) return false;
  await serveSitemapAddress(state, exchange, route, { siteRef, release });
  return true;
}
