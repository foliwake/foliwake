// Who may read what (publish/access.ts): preview credentials, service tokens, release rules and
// emergency restrictions.
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import type { SiteRefRecord, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import { ACCESS_FILE, type AccessConfig } from '@foliwake/release-formats/access';
import { globMatches } from '@foliwake/release-formats/query';
import { ROBOTS_PATH, listsRobotsFile } from '@foliwake/release-formats/robots-file';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { readIndexObject } from './index-reads.js';
import {
  readCodeRelease,
  readContentRelease,
  readObject,
  readSiteRelease,
} from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, send } from './responses.js';
import {
  checkAccessFile,
  isSitemapShaped,
  plainPagePath,
  routeIsOpen as releaseRouteIsOpen,
} from './route-access.js';
import { isIndexPath } from './route-shapes.js';

const PREVIEW_USER = 'preview';

type IndexRows = readonly (readonly string[])[];

function credentialsMatch(header: unknown, token: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return false;
  const expected = Buffer.from(`${PREVIEW_USER}:${token}`, 'utf8');
  const given = Buffer.from(Buffer.from(header.slice(6).trim(), 'base64').toString('utf8'), 'utf8');
  // Compare equal-length buffers only; the length check itself leaks nothing useful.
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether a preview that requires HTTP Basic credentials got the right ones. */
export function previewCredentialsAccepted(state: HandlerState, req: IncomingMessage): boolean {
  return state.authToken == null || credentialsMatch(req.headers.authorization, state.authToken);
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerTokenOf(req: IncomingMessage): string | null {
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '');
  return match ? match[1] : null;
}

async function readAccessFile(
  state: HandlerState,
  codeReleaseId: string,
  digest: string,
): Promise<AccessConfig> {
  const result = await readObject(state, `code/${codeReleaseId}/${ACCESS_FILE}`);
  if (result.status !== 'ok') throw new Unavailable(`${ACCESS_FILE} of ${codeReleaseId} is missing`);
  const { config, problem } = checkAccessFile(result.body, digest);
  if (!config) throw new Unavailable(`${ACCESS_FILE} of ${codeReleaseId} ${problem}`);
  return config;
}

// The rules of a code release. A damaged or invalid file is a 503, never an open or legacy answer.
export async function accessConfigOf(state: HandlerState, codeReleaseId: string): Promise<AccessConfig | null> {
  const cached = state.accessConfigs.get(codeReleaseId);
  if (cached !== undefined) return cached;
  const { files } = await readCodeRelease(state, codeReleaseId);
  const config = Object.hasOwn(files, ACCESS_FILE)
    ? await readAccessFile(state, codeReleaseId, files[ACCESS_FILE])
    : null;
  state.accessConfigs.set(codeReleaseId, config);
  return config;
}

// Whether anyone may read this mutable route, for the release the request is pinned to.
// A read broker refuses the rows of an index that lists closed pages to a caller without a token.
// That index is simply not open, so the caller gets a 401 rather than a 503.
async function readIndexRowsIfAllowed(
  state: HandlerState,
  pathname: string,
  digest: string,
): Promise<IndexRows | null> {
  try {
    return (await readIndexObject(state, pathname, digest)).rows;
  } catch (error) {
    if (error instanceof Unavailable) return null;
    throw error;
  }
}

function indexDigestOf(siteRelease: SiteReleaseRecord, pathname: string): string | null {
  const hasIndex = siteRelease.indexes && Object.hasOwn(siteRelease.indexes, pathname);
  return hasIndex ? siteRelease.indexes![pathname].digest : null;
}

/** Whether the path is the robots.txt of live code that has one: anybody may read that, whatever the rules. */
async function isRobotsFileRoute(state: HandlerState, pathname: string, codeReleaseId: string): Promise<boolean> {
  if (state.channel !== 'live' || pathname !== ROBOTS_PATH) return false;
  return listsRobotsFile((await readCodeRelease(state, codeReleaseId)).files);
}

async function routeIsOpen(state: HandlerState, pathname: string, siteRef: SiteRefRecord): Promise<boolean> {
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  if (await isRobotsFileRoute(state, pathname, siteRelease.code_release)) return true;
  return releaseRouteIsOpen(pathname, {
    config: await accessConfigOf(state, siteRelease.code_release),
    index: isIndexPath(pathname) ? { digest: indexDigestOf(siteRelease, pathname) } : null,
    entries: async () => (await readContentRelease(state, siteRelease.content_release)).entries,
    indexRows: async (digest) => readIndexRowsIfAllowed(state, pathname, digest),
  });
}

/**
 * Whether a chrome fragment page may be shown on the pages of the release `siteRef` pins: anyone may read
 * its route and no emergency restriction covers it. A fragment the rules close is not shown on any page,
 * since a page's token says nothing about the fragment.
 */
export async function fragmentIsShown(state: HandlerState, path: string, siteRef: SiteRefRecord): Promise<boolean> {
  if (emergencyRestriction(state, path) === 'forbidden') return false;
  return state.access === null || routeIsOpen(state, path, siteRef);
}

export async function tokenAccepted(
  state: HandlerState,
  req: IncomingMessage,
  pathname: string,
): Promise<boolean> {
  const token = bearerTokenOf(req);
  if (state.access === null || token === null) return false;
  return state.access.verifyToken(token, { site: state.site, path: pathname });
}

function isEmergencyDenied(state: HandlerState, route: string): boolean {
  const globs = state.access?.emergencyDeny ?? [];
  return globs.some((glob) => globMatches(glob, route));
}

/**
 * What the emergency restrictions mean for a request path, before anything is read: `forbidden`;
 * `no-cache` for an index while any restriction stands, since a stored copy may list a page denied
 * since; or `none`. An index or sitemap copies data of the pages it lists. The sitemap is not read row
 * by row here, so it is forbidden for as long as any restriction stands. The rows of an index are
 * checked by emergencyDeniesIndex, against the release the request is pinned to.
 */
export function emergencyRestriction(
  state: HandlerState,
  pathname: string,
): 'none' | 'no-cache' | 'forbidden' {
  const hasRestrictions = (state.access?.emergencyDeny ?? []).length > 0;
  if (!hasRestrictions) return 'none';

  const page = plainPagePath(pathname) ?? pathname;
  const namesRootPage = page === '/index' && isEmergencyDenied(state, '/');
  if (isEmergencyDenied(state, page) || namesRootPage || isSitemapShaped(pathname)) return 'forbidden';
  return isIndexPath(pathname) ? 'no-cache' : 'none';
}

/** Whether the index this release has at the path lists an emergency-denied page. */
export async function emergencyDeniesIndex(
  state: HandlerState,
  pathname: string,
  siteRef: SiteRefRecord,
): Promise<boolean> {
  if (emergencyRestriction(state, pathname) !== 'no-cache') return false;
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const digest = indexDigestOf(siteRelease, pathname);
  if (digest === null) return false;
  const rows = await readIndexRowsIfAllowed(state, pathname, digest);
  // Rows that cannot be read cannot be shown to be free of a denied page.
  if (rows === null) return true;
  return rows.some(([listedPath]) => isEmergencyDenied(state, listedPath));
}

export function answerTokenRequired(state: HandlerState, exchange: Exchange): void {
  const headers = { ...NO_STORE_TEXT_HEADERS, 'WWW-Authenticate': 'Bearer' };
  send(state, exchange, 401, headers, 'Authentication required\n');
}

// Decides a mutable route before anything of it is read: true to go on, false when answered 401.
export async function authorize(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  siteRef: SiteRefRecord,
): Promise<boolean> {
  if (await routeIsOpen(state, pathname, siteRef)) return true;
  if (await tokenAccepted(state, exchange.req, pathname)) {
    state.closedResponses.add(exchange.res);
    return true;
  }
  answerTokenRequired(state, exchange);
  return false;
}
