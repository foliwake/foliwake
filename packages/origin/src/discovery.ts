// `GET /.well-known/foliwake.json` (docs/contracts/discovery.md): the site's discovery document on
// its live and preview hosts. It reads nothing from the store: its facts are the site's settings,
// given to the handler (OriginSite.discovery). Live serves it to everyone (no access rules); preview
// behind the preview credentials, as every preview path. Never a token, secret or hook address.
import type { IncomingMessage } from 'node:http';

import { sha256Hex } from '@foliwake/versioned-repository/canonical';
import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { type DiscoverySite, discoveryDocument, publicOrigin } from '@foliwake/release-formats/discovery';
import { isLoopbackHost } from '@foliwake/release-formats/hosts';
import { cacheTagHeader } from './cache-tags.js';
import type { HandlerState } from './handler-state.js';
import type { SiteDiscoveryFacts } from './options.js';
import { type Exchange, ifNoneMatchHits, send } from './responses.js';

export { DISCOVERY_PATH } from '@foliwake/release-formats/discovery';

/** The validated facts of a handler: origins only, null for none or for a value that is not one. */
export type DiscoveryFacts = Omit<DiscoverySite, 'site'>;

const DISCOVERY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
};

export function discoveryFactsOf(facts: SiteDiscoveryFacts | null, liveUrl: string | null | undefined): DiscoveryFacts {
  return {
    liveUrl: publicOrigin(facts?.liveUrl ?? liveUrl),
    previewUrl: publicOrigin(facts?.previewUrl),
    mediaCdn: publicOrigin(facts?.mediaCdn),
  };
}

// The host a request names, lowercased, without a trailing dot; null when absent.
function requestHost(req: IncomingMessage): string | null {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.trim() === '') return null;
  return host
    .trim()
    .toLowerCase()
    .replace(/\.(?=:\d+$|$)/, '');
}

// On live, `live.url` is the origin the document is served from (an app checks that they are equal):
// the configured address when the request is for its host, otherwise this host with the configured
// scheme (https by default, http on loopback). Preview names the configured live address.
function liveUrlFor(state: HandlerState, req: IncomingMessage): string | null {
  const configured = state.discovery.liveUrl;
  const host = state.channel === 'live' ? requestHost(req) : null;
  if (host === null) return configured;
  if (configured !== null && new URL(configured).host === host) return configured;
  const loopbackScheme = isLoopbackHost(host) ? 'http:' : 'https:';
  const scheme = configured !== null ? new URL(configured).protocol : loopbackScheme;
  return publicOrigin(`${scheme}//${host}`) ?? configured;
}

export function serveDiscovery(state: HandlerState, exchange: Exchange, pathname: string): void {
  const site = { ...state.discovery, site: state.site, liveUrl: liveUrlFor(state, exchange.req) };
  const body = Buffer.from(`${JSON.stringify(discoveryDocument(site, HTML_CONTRACT), null, 2)}\n`);
  const etag = `"d1-${sha256Hex(body)}"`;
  const headers = { ...DISCOVERY_HEADERS, ...cacheTagHeader(state.site, pathname), ETag: etag };
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) return send(state, exchange, 304, headers, '');
  send(state, exchange, 200, { ...headers, 'Content-Length': body.length }, body);
}
