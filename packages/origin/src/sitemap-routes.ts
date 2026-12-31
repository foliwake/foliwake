// Serving the sitemap of site.yaml on live: its index and its parts (docs/contracts/releases-delivery.md §3.7). Every
// answer is decided anew from the reference of live (public-sitemap.ts), and no cache may keep one, a 404 neither: a
// page that is closed or unpublished is out of the sitemap from the next request on, and a new part is there at once.
import { type Digest, hexOf } from '@foliwake/versioned-repository/canonical';
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { ACCESS_FILE } from '@foliwake/release-formats/access';

import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { readSitemap } from './index-reads.js';
import { type SitemapReads, publicSitemapFile } from './public-sitemap.js';
import { readChannelRef, readCodeRelease, readObject, readSiteRelease } from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, answerNotPublished, ifNoneMatchHits, send } from './responses.js';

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

/** The bytes are checked against their digest when they are read; a warm handler has them under it in memory. */
async function serveFile(state: HandlerState, exchange: Exchange, digest: Digest, generation: number): Promise<void> {
  const bytes = await readSitemap(state, digest);
  const etag = `"s2-${hexOf(digest)}"`;
  const headers = { ...XML_HEADERS, ETag: etag, 'X-Site-Generation': String(generation) };
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) return send(state, exchange, 304, headers, '');
  send(state, exchange, 200, { ...headers, 'Content-Length': bytes.length }, bytes);
}

/**
 * GET/HEAD on live of any address that a sitemap could have (`isSitemapShaped`), whatever the release declares: the file,
 * a 404 or a 503, and nothing else answers. `broken` is thrown, and answered as every 503.
 */
export async function serveSitemapAddress(state: HandlerState, exchange: Exchange, route: string): Promise<void> {
  const siteRef = await readChannelRef(state);
  if (!siteRef) return answerNotPublished(state, exchange);
  const release = await readSiteRelease(state, siteRef.site_release);
  const decision = await publicSitemapFile(release, route, readsOf(state));
  if (decision.status === 'file') return serveFile(state, exchange, decision.digest, siteRef.generation);
  if (decision.status === 'broken')
    throw new Unavailable(`the sitemap of ${siteRef.site_release}: ${decision.problem}`);
  if (decision.status === 'closed') logRefusal(state, siteRef, decision.problem);
  send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
}
