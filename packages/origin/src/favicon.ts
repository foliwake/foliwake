// GET /favicon.ico: browsers, feed readers and crawlers ask for it without reading a page. A site whose
// site.yaml `head` names an icon answers with a redirect to that icon in the code release of the selected
// site release (faviconFile), so it changes with a code release; any other site answers as for a missing page.
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { faviconFile } from '@foliwake/release-formats/site-head';
import { cacheTagHeader } from './cache-tags.js';
import type { HandlerState } from './handler-state.js';
import { ROOT_DELIVERY, codeBaseOf, livePageDelivery, siteSettingsOf } from './live-delivery.js';
import { answerPageNotFound } from './pages.js';
import { readChannelRef, readCodeRelease, readShell, readSiteRelease } from './release-reads.js';
import { type Exchange, answerNotPublished, send } from './responses.js';

export const FAVICON_PATH = '/favicon.ico';

// Revalidated by browsers; a CDN keeps it as briefly as a page and purges it with the site's other routes.
const REDIRECT_HEADERS = {
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=300',
  'X-Content-Type-Options': 'nosniff',
};

async function codeBaseFor(state: HandlerState, codeReleaseId: string, codeRelease: { files: Record<string, string> }) {
  if (state.channel !== 'live') return codeBaseOf(ROOT_DELIVERY, codeReleaseId);
  const settings = await siteSettingsOf(state, codeReleaseId, codeRelease);
  return codeBaseOf(livePageDelivery(state, settings, FAVICON_PATH), codeReleaseId);
}

/** The redirect to the site's icon, or 404 for a site without one. Live and the plain preview host only. */
export async function serveFavicon(state: HandlerState, exchange: Exchange, pinnedRef?: SiteRefRecord): Promise<void> {
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange);
  const codeReleaseId = (await readSiteRelease(state, siteRef.site_release)).code_release;
  const codeRelease = await readCodeRelease(state, codeReleaseId);
  const shell = await readShell(state, codeReleaseId, codeRelease.shell);
  const icon = faviconFile(shell.head);
  if (icon === null) return answerPageNotFound(state, exchange, FAVICON_PATH, siteRef);
  const headers = {
    ...REDIRECT_HEADERS,
    Location: (await codeBaseFor(state, codeReleaseId, codeRelease)) + icon,
    ...cacheTagHeader(state.site, FAVICON_PATH),
    'X-Site-Generation': String(siteRef.generation),
  };
  send(state, exchange, 302, headers, '');
}
