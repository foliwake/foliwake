// The multi-site listener: every site gets its own handler (own caches, own token) behind its binding gate.
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Channel } from '@foliwake/versioned-repository/foliwake-records';
import { DEFAULT_BRANCH } from '@foliwake/release-formats/branches';
import { CACHE_PROBE_PATH } from '@foliwake/release-formats/delivery-paths';
import { DEFAULT_ORIGIN_HOST, assertSitesBindAllowed } from './bind-policy.js';
import { NO_BRANCH_HOST } from './branch-hosts.js';
import { createSiteHandler } from './handler.js';
import { createHttpServer, listen } from './listeners.js';
import {
  type Log,
  type OriginSite,
  type SitesOrigin,
  type SitesOriginOptions,
  type StartSitesOriginOptions,
  logToStderr,
} from './options.js';
import { requestPathname } from './route-shapes.js';
import { passBindingGate, verifyBinding, withPreviewNoStore } from './site-bindings.js';
import {
  type PreviewRouter,
  type RouteDraft,
  type RouteEntry,
  buildRoutes,
  createPreviewRouter,
  normalizeHost,
} from './site-routes.js';

function createRouteEntry(draft: RouteDraft, channel: Channel, log: Log): RouteEntry {
  const { site } = draft;
  if (site.authToken != null && channel !== 'preview') {
    throw new TypeError(`Site ${site.id}: authToken is only supported for the preview channel`);
  }
  const handler = createSiteHandler({
    store: site.store,
    site: site.id,
    channel,
    authToken: channel === 'preview' ? (site.authToken ?? null) : null,
    defaultBranch: site.defaultBranch ?? DEFAULT_BRANCH,
    siteHeader: site.id,
    access: site.access ?? null,
    responseCache: site.responseCache ?? null,
    readers: channel === 'live' ? (site.readers ?? null) : null,
    readerGrants: channel === 'live' ? (site.readerGrants ?? null) : null,
    assetStreams: site.assetStreams ?? null,
    slices: channel === 'live' ? (site.slices ?? null) : null,
    liveUrl: channel === 'live' ? (site.liveUrl ?? null) : null,
    discovery: site.discovery ?? null,
    log: (text) => log(`[site ${site.id}] ${text}`),
  });
  return { ...draft, handler, binding: { state: 'pending', checking: null } };
}

function reject(channel: Channel, req: IncomingMessage, res: ServerResponse, status: number, text: string): void {
  const headers = withPreviewNoStore(channel, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : text);
}

async function serveLiveHost(
  liveHosts: Map<string, RouteEntry>,
  host: string,
  log: Log,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const entry = liveHosts.get(host);
  if (!entry) return reject('live', req, res, 404, 'Unknown host\n');
  if (!(await passBindingGate(entry, 'live', log, req, res))) return;
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const isProbe = requestPathname(req) === CACHE_PROBE_PATH && isGetOrHead;
  if (isProbe) return entry.handler.probe(req, res);
  return entry.handler.handle(req, res, NO_BRANCH_HOST);
}

async function servePreviewHost(
  previewRoute: PreviewRouter,
  host: string,
  log: Log,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const route = previewRoute(host);
  if (!route) return reject('preview', req, res, 404, 'Unknown host\n');
  if (!(await passBindingGate(route.entry, 'preview', log, req, res))) return;
  return route.entry.handler.handle(req, res, route.branchHost);
}

// Two descriptions of one site that route and serve alike: its handler (caches) and binding gate are kept.
function sameSite(a: OriginSite, b: OriginSite): boolean {
  const keys = [
    'id',
    'store',
    'previewBaseHost',
    'authToken',
    'defaultBranch',
    'storageTarget',
    'branchHostDomain',
    'org',
    'access',
    'responseCache',
    'readers',
    'readerGrants',
    'assetStreams',
    'slices',
    'liveUrl',
  ] as const;
  const sameDiscovery = JSON.stringify(a.discovery ?? null) === JSON.stringify(b.discovery ?? null);
  const sameHosts = (a.liveHosts ?? []).join(' ') === (b.liveHosts ?? []).join(' ');
  return keys.every((key) => (a[key] ?? null) === (b[key] ?? null)) && sameHosts && sameDiscovery;
}

interface Routing {
  liveHosts: Map<string, RouteEntry>;
  previewBases: Array<[string, RouteEntry]>;
  previewRoute: PreviewRouter;
  entries: Set<RouteEntry>;
}

// The route table of `sites`, each site's entry created once, or taken from `previous` when unchanged.
function routingOf(
  channel: Channel,
  sites: readonly OriginSite[],
  log: Log,
  allowNoSites: boolean,
  previous: Routing | null,
): Routing {
  const routes =
    allowNoSites && sites.length === 0
      ? { liveHosts: new Map<string, RouteDraft>(), previewBases: [] }
      : buildRoutes(channel, sites);
  const kept = new Map([...(previous?.entries ?? [])].map((entry) => [entry.site.id, entry]));
  const served = new Map<RouteDraft, RouteEntry>();
  const entryOf = (draft: RouteDraft): RouteEntry => {
    const known = served.get(draft);
    if (known) return known;
    const old = kept.get(draft.site.id);
    const entry =
      old && sameSite(old.site, draft.site)
        ? Object.assign(old, { ...draft, handler: old.handler, binding: old.binding })
        : createRouteEntry(draft, channel, log);
    served.set(draft, entry);
    return entry;
  };
  const withEntry = ([host, draft]: [string, RouteDraft]): [string, RouteEntry] => [host, entryOf(draft)];
  const liveHosts = new Map([...routes.liveHosts].map(withEntry));
  const previewBases = routes.previewBases.map(withEntry);
  const entries = new Set([...liveHosts.values(), ...previewBases.map(([, entry]) => entry)]);
  return { liveHosts, previewBases, previewRoute: createPreviewRouter(previewBases), entries };
}

/**
 * The multi-site request listener (no socket). `sites`: [{ id, store,
 * liveHosts, previewBaseHost, authToken, defaultBranch }]. `replaceSites` swaps
 * the list while it listens (sites in a database):
 * an unchanged site keeps its handler and binding gate, a new or changed one is
 * checked by its first request. A list the routing rules refuse throws and
 * leaves the served list as it was.
 */
export function createSitesOrigin({
  channel = 'live',
  tls = null,
  sites,
  log = logToStderr,
  allowNoSites = false,
}: SitesOriginOptions): SitesOrigin {
  let routing = routingOf(channel, sites, log, allowNoSites, null);

  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Absolute-form targets carry their own authority; refuse rather than
    // choose between it and Host.
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) {
      return reject(channel, req, res, 400, 'Bad request target\n');
    }
    const host = normalizeHost(req.headers.host);
    if (host === null) return reject(channel, req, res, 400, 'Malformed Host\n');
    // One routing per request: a replacement during it does not mix two lists.
    const { liveHosts, previewRoute } = routing;
    if (channel === 'live') return serveLiveHost(liveHosts, host, log, req, res);
    return servePreviewHost(previewRoute, host, log, req, res);
  };
  // Start-up check: a mismatched binding refuses the whole start (a
  // configuration error); an unreadable store only keeps that site gated.
  return Object.assign(createHttpServer(tls, listener), {
    verifyBindings: async (): Promise<void> => {
      for (const entry of routing.entries) await verifyBinding(entry, log, { startup: true });
    },
    checkSites: (next: OriginSite[]): void => {
      if (!(allowNoSites && next.length === 0)) buildRoutes(channel, next);
    },
    replaceSites: (next: OriginSite[]): void => {
      routing = routingOf(channel, next, log, allowNoSites, routing);
    },
    siteOf: (hostHeader: unknown): string | null => {
      const host = normalizeHost(hostHeader);
      if (host === null) return null;
      return (channel === 'live' ? routing.liveHosts.get(host) : routing.previewRoute(host)?.entry)?.site.id ?? null;
    },
    branchHostOf: (hostHeader: unknown): boolean => {
      const host = normalizeHost(hostHeader);
      if (host === null || channel === 'live') return false;
      return routing.previewRoute(host)?.branchHost.explicit === true;
    },
  });
}

export async function startSitesOrigin({
  channel = 'live',
  port,
  host = DEFAULT_ORIGIN_HOST,
  tls = null,
  sites,
  log = logToStderr,
  allowNoSites = false,
}: StartSitesOriginOptions): Promise<SitesOrigin> {
  assertSitesBindAllowed({ channel, host, tls, sites });
  const server = createSitesOrigin({ channel, tls, sites, log, allowNoSites });
  await server.verifyBindings();
  // A replacement passes the same bind rules as the start (a preview token on a network address).
  const check = server.checkSites;
  const replace = server.replaceSites;
  server.checkSites = (next) => {
    assertSitesBindAllowed({ channel, host, tls, sites: next });
    check(next);
  };
  server.replaceSites = (next) => {
    server.checkSites(next);
    replace(next);
  };
  return listen(server, port, host);
}
