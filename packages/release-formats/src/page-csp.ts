// The Content-Security-Policy of a composed release page. The page has one inline script, the import map
// of `@foliwake/block-kit` (import-map.ts), allowed by its SHA-256; the hash changes with the code
// release, so a policy that names it is computed per page, never written once into a CDN rule.
// Shared by the history view (src/history/headers.ts) and the live origin (site.yaml `delivery.csp`).
import { createHash } from 'node:crypto';

import { isEmbedFrameOrigin } from './embeds.js';
import { importMapText } from './import-map.js';

/** The CSP source (`'sha256-…'`) that allows the import map of the code release at `codeBase`. */
export function importMapHashSource(codeBase: string): string {
  return `'sha256-${createHash('sha256').update(importMapText(codeBase)).digest('base64')}'`;
}

/**
 * The `frame-src` of a page that embeds players (embeds.ts): the host and the player origins it names,
 * listed services only, each once, sorted. None without players: `default-src 'self'` applies, as before.
 */
function frameSource(frameOrigins: readonly string[]): string[] {
  const listed = [...new Set(frameOrigins.filter(isEmbedFrameOrigin))].sort();
  return listed.length === 0 ? [] : [`frame-src 'self' ${listed.join(' ')}`];
}

/**
 * The strict policy of a live page (`delivery.csp: strict`): scripts, styles, fonts and requests from
 * the page's own host only, the import map by its hash, images also from `imageOrigins` (an entry's
 * image CDN), frames also from `frameOrigins` (the players of its `embed` components, listed services
 * only). Forms may post to the host and the page may be framed by it: on a host shared with another
 * system, both are the same site.
 */
export function livePageCsp(
  codeBase: string,
  imageOrigins: readonly string[] = [],
  frameOrigins: readonly string[] = [],
): string {
  const images = ["'self'", 'data:', ...imageOrigins].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' ${importMapHashSource(codeBase)}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${images}`,
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self'",
    ...frameSource(frameOrigins),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}
