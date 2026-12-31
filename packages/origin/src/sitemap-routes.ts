// Serving the sitemap of site.yaml on live: its index and its parts (docs/contracts/releases-delivery.md §3.7). Every
// answer is decided anew from the reference of live, and no cache may keep one: a page that is closed or unpublished
// is out of the sitemap from the next request on.
import { hexOf } from '@foliwake/versioned-repository/canonical';
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';

import { accessConfigOf } from './access.js';
import type { HandlerState } from './handler-state.js';
import { readSitemap } from './index-reads.js';
import { type SitemapReads, publicSitemapFile, sitemapAtRoute } from './public-sitemap.js';
import { readChannelRef, readCodeRelease, readObject, readSiteRelease } from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, answerNotPublished, ifNoneMatchHits, send } from './responses.js';

const XML_HEADERS = {
  'Content-Type': 'application/xml; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function readsOf(state: HandlerState): SitemapReads {
  return {
    codeFiles: async (codeRelease) => (await readCodeRelease(state, codeRelease)).files,
    accessRules: (codeRelease) => accessConfigOf(state, codeRelease),
    object: async (key) => {
      const found = await readObject(state, key);
      return found.status === 'ok' ? found.body : null;
    },
    closedWithoutRules: state.access !== null,
  };
}

/** Says once for a release why its sitemap is not shown: it is asked for again and again. */
function logRefusal(state: HandlerState, { site_release: release }: SiteRefRecord, problem: string): void {
  if (state.sitemapRefusals.has(release)) return;
  state.sitemapRefusals.clear();
  state.sitemapRefusals.add(release);
  state.log(`[origin] the sitemap of ${release} is not shown: ${problem}`);
}

function answerNone(state: HandlerState, exchange: Exchange): void {
  send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
}

async function serveFile(
  state: HandlerState,
  exchange: Exchange,
  digest: string,
  { generation }: SiteRefRecord,
): Promise<void> {
  const bytes = await readSitemap(state, digest);
  const etag = `"s2-${hexOf(digest)}"`;
  const headers = { ...XML_HEADERS, ETag: etag, 'X-Site-Generation': String(generation) };
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) return send(state, exchange, 304, headers, '');
  send(state, exchange, 200, { ...headers, 'Content-Length': bytes.length }, bytes);
}

/**
 * GET/HEAD of any address that a sitemap could have (`isSitemapShaped`): the index or a part of the sitemap of the
 * release that is live, else 404. Preview and branch hosts have none, and nothing is read for them: a preview may run
 * without a password.
 */
export async function serveSitemap(state: HandlerState, exchange: Exchange, route: string): Promise<void> {
  if (state.channel !== 'live') return answerNone(state, exchange);
  const siteRef = await readChannelRef(state);
  if (!siteRef) return answerNotPublished(state, exchange);
  const release = await readSiteRelease(state, siteRef.site_release);
  const entry = sitemapAtRoute(release, route);
  if (entry === null) return answerNone(state, exchange);
  if (entry.origin !== state.liveUrl) {
    const now = state.liveUrl ?? 'not configured';
    logRefusal(state, siteRef, `it was made for ${entry.origin}, and the live address is ${now}; publish again`);
    return answerNone(state, exchange);
  }
  const decision = await publicSitemapFile(release, route, readsOf(state));
  if (decision.status === 'file') return serveFile(state, exchange, decision.digest, siteRef);
  if (decision.status === 'closed') logRefusal(state, siteRef, decision.problem);
  answerNone(state, exchange);
}
