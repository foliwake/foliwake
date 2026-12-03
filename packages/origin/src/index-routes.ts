// Serving query indexes and sitemaps (query-index.md §3, §4).
import type { IncomingMessage } from 'node:http';

import { hexOf } from '@foliwake/versioned-repository/canonical';
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { cacheTagHeader, indexTag } from './cache-tags.js';
import type { HandlerState } from './handler-state.js';
import type { BranchHost } from './hosts.js';
import { readIndexObject, readSitemap } from './index-reads.js';
import { ifNoneMatchMatches, sheetBytes, sheetEtag, sheetParams } from './indexes.js';
import { readChannelRef, readSiteRelease } from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, answerNotPublished, send } from './responses.js';
import { sitemapTargetOf } from './route-access.js';
import { requestQuery } from './route-shapes.js';

const INDEX_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=300, stale-if-error=86400',
  'X-Content-Type-Options': 'nosniff',
};
const INDEX_404_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=60',
  'X-Content-Type-Options': 'nosniff',
};
const SITEMAP_HEADERS = { ...INDEX_HEADERS, 'Content-Type': 'application/xml; charset=utf-8' };

const BRANCH_HOST_REFUSAL_HEADERS = { ...NO_STORE_TEXT_HEADERS, 'X-Index-Unavailable': 'branch-host' };

/**
 * An index's part of its cache key: its effective parameters, so other query text cannot split or
 * poison an entry. Null for bad parameters, which serveIndex answers without a lookup or anything stored.
 */
export function indexCacheQuery(req: IncomingMessage): string | null {
  const params = sheetParams(requestQuery(req));
  return params.problem === undefined ? `offset=${params.offset}&limit=${params.limit}` : null;
}

function releaseHeaders(state: HandlerState, siteRef: SiteRefRecord, target: string): Record<string, string> {
  return {
    ...cacheTagHeader(state.site, target, indexTag(state.site, target)),
    'X-Site-Generation': String(siteRef.generation),
    ...(state.channel === 'preview' ? { 'X-Preview-Release': siteRef.site_release } : {}),
  };
}

// GET/HEAD <target>: the index of the site release this channel's ref selects (live; the plain
// preview host serves the preview release's, protected by send()). Branch hosts have none.
export async function serveIndex(
  state: HandlerState,
  exchange: Exchange,
  target: string,
  branchHost: BranchHost,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  if (branchHost.explicit) {
    const text =
      'Query indexes are not served on branch hosts: a branch selects code without a site release. ' +
      'Use the plain preview host.\n';
    return send(state, exchange, 404, BRANCH_HOST_REFUSAL_HEADERS, text);
  }
  const params = sheetParams(requestQuery(exchange.req));
  if (params.problem !== undefined) {
    return send(state, exchange, 400, NO_STORE_TEXT_HEADERS, `Bad request: ${params.problem}.\n`);
  }
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange);
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const tagged = releaseHeaders(state, siteRef, target);
  const hasIndex = siteRelease.indexes && Object.hasOwn(siteRelease.indexes, target);
  const indexEntry = hasIndex ? siteRelease.indexes![target] : null;
  if (!indexEntry) return send(state, exchange, 404, { ...INDEX_404_HEADERS, ...tagged }, 'Not found\n');
  const { digest } = indexEntry;
  const index = await readIndexObject(state, target, digest); // read and digest-checked before any 304
  const etag = sheetEtag(digest, params.offset, params.limit);
  const headers = { ...INDEX_HEADERS, ...tagged, ETag: etag, 'X-Index-Digest': digest };
  if (ifNoneMatchMatches(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  const body = sheetBytes(index, params.offset, params.limit);
  send(state, exchange, 200, { ...headers, 'Content-Length': body.length }, body);
}

// GET/HEAD <sitemap target>: the sitemap of the selected site release (query-index.md §3, §4), with the
// same channel, auth and branch-host rules as the indexes. Query strings are ignored. Any `.xml` path
// comes here; it is the sitemap only when the release serves its sitemap there (`sitemap.target`).
export async function serveSitemap(
  state: HandlerState,
  exchange: Exchange,
  target: string,
  branchHost: BranchHost,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  if (branchHost.explicit) {
    const text =
      'The sitemap is not served on branch hosts: a branch selects code without a site release. ' +
      'Use the plain preview host.\n';
    return send(state, exchange, 404, BRANCH_HOST_REFUSAL_HEADERS, text);
  }
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange);
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const tagged = releaseHeaders(state, siteRef, target);
  const sitemap = sitemapTargetOf(siteRelease.sitemap) === target ? siteRelease.sitemap! : null;
  if (!sitemap) return send(state, exchange, 404, { ...INDEX_404_HEADERS, ...tagged }, 'Not found\n');
  // Read and digest-checked before any 304 (the bytes are served as stored).
  const bytes = await readSitemap(state, sitemap.digest);
  const etag = `"s1-${hexOf(sitemap.digest)}"`;
  const headers = { ...SITEMAP_HEADERS, ...tagged, ETag: etag };
  if (ifNoneMatchMatches(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  send(state, exchange, 200, { ...headers, 'Content-Length': bytes.length }, bytes);
}
