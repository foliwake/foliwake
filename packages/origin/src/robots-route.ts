// GET /robots.txt on live: the robots.txt of the site code that is live (docs/contracts/releases-delivery.md §3.8).
// Only a code release that lists the file has this route, and it is reached where a missing page is: a site without
// the file answers as it always did, by the same reads. With the file, anybody may read it, whatever the access rules
// say of pages; no cache keeps it, since its last line depends on whether the sitemap is shown at this moment.
import { digestBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';
import type { SiteRefRecord, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import { ROBOTS_FILE, ROBOTS_PATH, listsRobotsFile, robotsBody } from '@foliwake/release-formats/robots-file';

import { emergencyRestriction } from './access.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { publicSitemapFile } from './public-sitemap.js';
import { readObject } from './release-reads.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, ifNoneMatchHits, send } from './responses.js';
import { logSitemapRefusal, sitemapReadsOf } from './sitemap-routes.js';

interface CodeFiles {
  files: Readonly<Record<string, string>>;
}

/** Whether this request is for the robots.txt of live code that has one. Preview and branch hosts have none. */
export function isRobotsRoute(state: HandlerState, pathname: string, codeRelease: CodeFiles): boolean {
  return state.channel === 'live' && pathname === ROBOTS_PATH && listsRobotsFile(codeRelease.files);
}

/** The file as the store has it now, checked against the digest its code release lists. */
async function readRobotsFile(state: HandlerState, codeReleaseId: string, digest: string): Promise<Buffer> {
  const found = await readObject(state, `code/${codeReleaseId}/${ROBOTS_FILE}`);
  if (found.status !== 'ok') throw new Unavailable(`${ROBOTS_FILE} of ${codeReleaseId} is missing`);
  if (digestBytes(found.body) !== digest) {
    throw new Unavailable(`${ROBOTS_FILE} of ${codeReleaseId} failed its digest check`);
  }
  return found.body;
}

/**
 * The address of the release's sitemap, when this delivery would show its index to anybody right now: the decision
 * of the sitemap's own route (public-sitemap.ts), under the same emergency restrictions. Null otherwise.
 */
async function shownSitemap(state: HandlerState, siteRef: SiteRefRecord, release: SiteReleaseRecord) {
  const entry = release.sitemap_files;
  if (entry?.manifest === undefined) return null;
  if (emergencyRestriction(state, entry.target) === 'forbidden') return null;
  const decision = await publicSitemapFile(release, entry.target, sitemapReadsOf(state));
  if (decision.status === 'file') return `${entry.origin}${entry.target}`;
  if (decision.status !== 'none') logSitemapRefusal(state, siteRef, decision.problem);
  return null;
}

/**
 * The same, for the file: a sitemap whose records cannot be read is not named, and the file is served without the
 * line. Crawlers take a robots.txt that fails for "nothing may be fetched".
 */
async function sitemapToName(state: HandlerState, siteRef: SiteRefRecord, release: SiteReleaseRecord) {
  try {
    return await shownSitemap(state, siteRef, release);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    logSitemapRefusal(state, siteRef, error.message);
    return null;
  }
}

/** Answers a request that `isRobotsRoute` accepted: 200, or 304 for its ETag; 503 when the file is lost or damaged. */
export async function serveRobots(
  state: HandlerState,
  exchange: Exchange,
  siteRef: SiteRefRecord,
  release: SiteReleaseRecord,
  codeRelease: CodeFiles,
): Promise<void> {
  const file = await readRobotsFile(state, release.code_release, codeRelease.files[ROBOTS_FILE]!);
  const body = Buffer.from(robotsBody(file, await sitemapToName(state, siteRef, release)));
  const etag = `"r1-${sha256Hex(body)}"`;
  const headers = { ...NO_STORE_TEXT_HEADERS, ETag: etag, 'X-Site-Generation': String(siteRef.generation) };
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) return send(state, exchange, 304, headers, '');
  send(state, exchange, 200, { ...headers, 'Content-Length': body.length }, body);
}
