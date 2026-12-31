// One site's request handler for one channel: the steps of a request, in order.
//
// `handle(req, res, branchHost)` takes the branch selection already derived
// from the Host by the caller ({ explicit: false } = default branch).
// `siteHeader` (multi-site mode) is sent as X-Foliwake-Site on every response.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { propertyOf, type SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { requestRedirectPath } from '@foliwake/release-formats/redirects';
import { BRAND } from '@foliwake/release-formats/brand';
import {
  authorize,
  bearerTokenOf,
  emergencyDeniesIndex,
  emergencyRestriction,
  previewCredentialsAccepted,
} from './access.js';
import { indexedFileAbove } from './asset-urls.js';
import { serveCodeFile, serveMediaFile } from './assets.js';
import { BLOCK_CATALOG_PATH, serveBlockCatalog } from './block-catalog.js';
import { NO_BRANCH_HOST, type RequestBranch, resolveRequestBranch } from './branch-hosts.js';
import { serveBranchHostPage } from './branch-pages.js';
import { pinCacheTarget } from './cache-targets.js';
import { answerRouteFromCache } from './cached-responses.js';
import { DISCOVERY_PATH, serveDiscovery } from './discovery.js';
import { NotFound, Unavailable } from './errors.js';
import { FAVICON_PATH, serveFavicon } from './favicon.js';
import { type HandlerState, type SiteHandlerOptions, createHandlerState } from './handler-state.js';
import type { BranchHost } from './hosts.js';
import { indexCacheQuery, serveIndex, serveSitemap } from './index-routes.js';
import { markdownPagePath, serveMarkdownRoute } from './markdown-pages.js';
import { servePage } from './pages.js';
import { servePlainRoute } from './plain-pages.js';
import { redirectProbe } from './redirect-probe.js';
import { probe } from './probe.js';
import { readGrants } from './read-context.js';
import { readChannelRef, readSiteRelease } from './release-reads.js';
import { routeCacheKey } from './response-cache.js';
import {
  BARE_NO_STORE_TEXT_HEADERS,
  type Exchange,
  NO_STORE_TEXT_HEADERS,
  UNAVAILABLE_HEADERS,
  UNAVAILABLE_PAGE,
  answerNotPublished,
  send,
} from './responses.js';
import { isSitemapShaped, plainPagePath } from './route-access.js';
import { isAssetRoute, isIndexPath, isPrivateKeyRoute, requestPathname } from './route-shapes.js';
import { answeredSitemap } from './sitemap-routes.js';
import { serveSlice } from './slice-assets.js';

export interface SiteHandler {
  site: string;
  handle(req: IncomingMessage, res: ServerResponse, host: BranchHost): Promise<void>;
  probe(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function createSiteHandler(options: SiteHandlerOptions): SiteHandler {
  const state = createHandlerState(options);
  return {
    site: state.site,
    handle: (req, res, host) => handle(state, req, res, host),
    probe: (req, res) => probe(state, req, res),
  };
}

// Tells a broker-backed store which route this request's reads are for.
function handle(state: HandlerState, req: IncomingMessage, res: ServerResponse, host: BranchHost): Promise<void> {
  if (!state.access) return handleRequest(state, req, res, host);
  const grant = { path: requestPathname(req), token: bearerTokenOf(req) };
  return readGrants.run(grant, () => handleRequest(state, req, res, host));
}

async function handleRequest(
  state: HandlerState,
  req: IncomingMessage,
  res: ServerResponse,
  host: BranchHost,
): Promise<void> {
  const exchange: Exchange = { req, res, method: req.method };
  if (req.method !== 'GET' && req.method !== 'HEAD') return answerMethodNotAllowed(state, exchange);
  const pathname = requestPathname(req);
  try {
    if (req.method === 'HEAD' && (await redirectProbe(state, exchange, pathname))) return;
    if (!previewCredentialsAccepted(state, req)) return answerCredentialsRequired(state, exchange);
    await answerRoute(state, exchange, pathname, host);
  } catch (error) {
    answerFailure(state, exchange, pathname, error);
  }
}

async function answerRoute(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  requestHost: BranchHost,
): Promise<void> {
  if (isTraversalPath(pathname) || isPrivateKeyRoute(pathname)) throw new NotFound();
  // Escaped legacy addresses are not page routes. Check the same release that will answer before
  // consulting emergency restrictions or access rules, which could otherwise turn the old 404 into a challenge.
  const escaped = pathname.includes('%') ? await escapedRelease(state) : undefined;
  // Preview only: which branch's code this request is for. Live ignores Host.
  const host = state.channel === 'preview' ? requestHost : NO_BRANCH_HOST;
  // Access control: on a miss one pointer read pins the release for the emergency index check, the
  // decision and the response. Committed code and media are public and have their own eligibility proof below.
  const restriction = emergencyRestriction(state, pathname);
  if (restriction === 'forbidden') return answerForbidden(state, exchange);
  const slicedFile = state.slices === null ? null : indexedFileAbove(pathname);
  if (slicedFile !== null) {
    // A restriction on a file holds for its slices too.
    if (emergencyRestriction(state, slicedFile) === 'forbidden') return answerForbidden(state, exchange);
    return serveSlice(state, exchange);
  }
  // Public site facts, no release read: not behind the release's access rules (live) or a branch.
  if (pathname === DISCOVERY_PATH) return serveDiscovery(state, exchange, pathname);

  // Before any cache is asked or written: the site that is live decides whether this is an address of its sitemap.
  let live: SiteRefRecord | undefined;
  if (state.sitemaps.isOn && state.channel === 'live' && isSitemapShaped(pathname)) {
    const siteRef = await readChannelRef(state);
    if (!siteRef) return answerNotPublished(state, exchange);
    if (await answeredSitemap(state, exchange, pathname, siteRef)) return;
    live = siteRef;
  }

  let pinnedRef: SiteRefRecord | undefined;
  if (!isAssetRoute(pathname)) {
    const mayUseCache = restriction === 'none' && !pathname.includes('%');
    if (mayUseCache && (await answeredFromRouteCache(state, exchange, pathname))) return;
    const pin = await pinRelease(state, exchange, pathname, escaped ?? live);
    if (pin.answered) return;
    pinnedRef = pin.siteRef;
  }

  // Query indexes (query-index.md §4): any explicit branch host, known or not, has none.
  if (isIndexPath(pathname)) return serveIndex(state, exchange, pathname, host, pinnedRef);
  if (isSitemapShaped(pathname)) return serveSitemap(state, exchange, pathname, host, pinnedRef);

  const branch = await resolveRequestBranch(state, exchange, host);
  if (!branch) return;
  return serveForBranch(state, exchange, pathname, branch, pinnedRef);
}

async function escapedRelease(state: HandlerState) {
  const ref = await readChannelRef(state);
  if (!ref || !(await readSiteRelease(state, ref.site_release)).redirects?.rows) throw new NotFound();
  return ref;
}

function isTraversalPath(pathname: string): boolean {
  // Encoded spellings of ordinary page paths are still refused before any store read.
  if (pathname.includes('%')) return !requestRedirectPath(pathname);
  const hasEscapeOrBackslash = /[\\\0]/.test(pathname);
  const hasDotSegment = pathname.split('/').some((segment) => segment === '.' || segment === '..');
  return hasEscapeOrBackslash || hasDotSegment;
}

async function answeredFromRouteCache(state: HandlerState, exchange: Exchange, pathname: string): Promise<boolean> {
  if (!state.responseCache) return false;
  const query = isIndexPath(pathname) ? indexCacheQuery(exchange.req) : '';
  if (query === null) return false;
  return answerRouteFromCache(state, exchange, pathname, routeCacheKey(state.site, pathname, query));
}

/** One pointer read for a request that has access rules or a cache: all of them go by the same release. */
async function pinRelease(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  pinned?: SiteRefRecord,
): Promise<{ answered: boolean; siteRef?: SiteRefRecord }> {
  if (!state.access && !state.responseCache) return pinned ? { answered: false, siteRef: pinned } : { answered: false };
  const siteRef = pinned ?? (await readChannelRef(state));
  if (!siteRef) {
    answerNotPublished(state, exchange);
    return { answered: true };
  }
  if (await emergencyDeniesIndex(state, pathname, siteRef)) {
    answerForbidden(state, exchange);
    return { answered: true };
  }
  if (state.access && !(await authorize(state, exchange, pathname, siteRef))) return { answered: true };
  pinCacheTarget(state, exchange.res, siteRef);
  return { answered: false, siteRef };
}

function serveForBranch(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  branch: RequestBranch,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  const segments = pathname.split('/').slice(1);
  if (segments[0] === 'code' && segments.length >= 3) return serveCodeFile(state, exchange, segments, branch);
  if (segments[0] === 'media' && segments.length === 2) {
    return serveMediaFile(state, exchange, segments[1], branch);
  }

  const isPreview = state.channel === 'preview';
  // Branch hosts have no favicon route: their pages link the branch code's icon themselves.
  if (pathname === FAVICON_PATH && !branch.host.explicit) return serveFavicon(state, exchange, pinnedRef);
  if (
    isPreview &&
    !branch.host.explicit &&
    (pathname === BLOCK_CATALOG_PATH || pathname.startsWith(`${BLOCK_CATALOG_PATH}/`))
  )
    return serveBlockCatalog(state, exchange, pathname, pinnedRef);
  const markdownPath = isPreview ? markdownPagePath(pathname) : null;
  if (markdownPath !== null) return serveMarkdownRoute(state, exchange, markdownPath, branch);
  const plainPath = plainPagePath(pathname);
  if (plainPath !== null) return servePlainRoute(state, exchange, plainPath, branch, pinnedRef);

  const { host } = branch;
  if (isPreview && host.explicit) return serveBranchHostPage(state, exchange, pathname, { ...branch, host }, pinnedRef);
  // Live, or the plain preview host (author review view: preview content + its pinned code).
  return servePage(state, exchange, pathname, pinnedRef);
}

function answerMethodNotAllowed(state: HandlerState, exchange: Exchange): void {
  send(state, exchange, 405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }, 'Method not allowed\n');
}

function answerCredentialsRequired(state: HandlerState, exchange: Exchange): void {
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'WWW-Authenticate': `Basic realm="${BRAND.displayName} preview", charset="UTF-8"`,
  };
  send(state, exchange, 401, headers, 'Authentication required\n');
}

function answerForbidden(state: HandlerState, exchange: Exchange): void {
  send(state, exchange, 403, BARE_NO_STORE_TEXT_HEADERS, 'Forbidden\n');
}

function answerFailure(state: HandlerState, exchange: Exchange, pathname: string, error: unknown): void {
  if (error instanceof NotFound) return send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
  if (error instanceof Unavailable) {
    state.log(`[origin] 503 for ${pathname}: ${error.message}`);
    return send(state, exchange, 503, UNAVAILABLE_HEADERS, UNAVAILABLE_PAGE);
  }
  state.log(`[origin] internal error for ${pathname}: ${propertyOf(error, 'stack') ?? error}`);
  if (exchange.res.headersSent) {
    exchange.res.destroy(error instanceof Error ? error : undefined);
    return;
  }
  send(state, exchange, 500, BARE_NO_STORE_TEXT_HEADERS, 'Internal error\n');
}
