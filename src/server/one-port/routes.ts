// Which part of `foliwake server` answers a request on its one port, by Host and path:
//
//   <public origin host>  /api/rpc with a Bearer token,
//                          /api/sites/<site>/files/* and …/media/* with one,
//                          /api/auth/*, /device*,
//                          /api/version                     → api      (core over HTTP, CLI login)
//                          either without one               → admin    (with the dashboard session's grant)
//                          /_foliwake/preview               → preview-access (signed-in browser → preview)
//                          anything else                    → admin    (dashboard, /auth/* sign-in)
//   *.<preview domain>     /_foliwake/preview               → preview-enter (sets the preview cookie)
//                          /_foliwake/view/…                → preview-view (an author's view of a document)
//                          anything else                    → preview  (author preview, branch hosts)
//   *.<history domain>     any path                         → history  (past releases, signed-in admins only)
//   <review host>          any path                         → integration (Drupal editor API, review pages)
//   anything else                                           → live     (managed *.<live domain> and custom live hosts)

export type Target =
  | 'api'
  | 'admin'
  | 'preview-access'
  | 'preview-enter'
  | 'preview-view'
  | 'preview'
  | 'history'
  | 'integration'
  | 'live';

export const PREVIEW_ACCESS_PATH = '/_foliwake/preview';
/** The author's view of a source document (src/core/authors/paths.ts VIEW_PREFIX). */
const VIEW_PREFIX = '/_foliwake/view/';

/** The part of the preview host a path goes to. */
const previewTarget = (pathname: string): Target => {
  if (pathname === PREVIEW_ACCESS_PATH) return 'preview-enter';
  return pathname.startsWith(VIEW_PREFIX) ? 'preview-view' : 'preview';
};

export interface RouteTable {
  /** The dashboard's host name (the public origin's), lowercase, no port. */
  adminHost: string;
  previewDomain: string;
  /** Hosts `r-<release>--<site>.<historyDomain>`; absent: no history on this port. */
  historyDomain?: string;
  /** The Drupal editor integration's host; absent: no integration on this port. */
  reviewHost?: string;
}

/** The host name of a Host header, lowercase, without its port; null when it is not a plain host[:port]. */
export function hostNameOf(header: string | undefined): string | null {
  const match = /^([a-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec((header ?? '').toLowerCase());
  return match ? match[1] : null;
}

const under = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const isRpcPath = (pathname: string): boolean => pathname === '/api/rpc' || pathname.startsWith('/api/rpc/');

// Core over HTTP is served twice: to the CLI with its sign-in token (the API) and to the dashboard
// with its session cookie and CSRF header (the admin). A Bearer token says which one is meant.
// The routes of files and of originals too: with a Bearer key the API's (src/http/files-routes.ts, media-routes.ts),
// without one the few a dashboard session may use (src/http/session-media.ts).
const isFilesPath = (pathname: string): boolean => /^\/api\/sites\/[^/]+\/(?:files|media)\//.test(pathname);

function isApiPath(pathname: string, bearer: boolean): boolean {
  if (isRpcPath(pathname) || isFilesPath(pathname)) return bearer;
  if (pathname === '/api/version') return true;
  return pathname.startsWith('/api/auth/') || pathname === '/device' || pathname.startsWith('/device/');
}

/** The target of a request; null when its Host header is unusable (answer 400). */
export function routeOf(hostHeader: string | undefined, pathname: string, table: RouteTable, authorization?: string): Target | null {
  const host = hostNameOf(hostHeader);
  if (host === null) return null;
  if (under(host, table.previewDomain)) return previewTarget(pathname);
  if (table.historyDomain && host.endsWith(`.${table.historyDomain}`)) return 'history';
  if (table.reviewHost && host === table.reviewHost) return 'integration';
  if (host === table.adminHost) {
    if (pathname === PREVIEW_ACCESS_PATH) return 'preview-access';
    return isApiPath(pathname, /^Bearer\s/i.test(authorization ?? '')) ? 'api' : 'admin';
  }
  return 'live';
}
