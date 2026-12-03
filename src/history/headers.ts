// The headers of history responses (origin.ts), with their Content-Security-Policy. A release page has one
// inline script, the import map of `@foliwake/block-kit` (release-formats/import-map.ts), allowed by its hash (pageCsp);
// nothing else runs inline.
import { importMapHashSource } from '@foliwake/release-formats/page-csp';

/** The policy of a history response; `scriptHash` (a source such as 'sha256-…') also allows one inline script. */
function historyCsp(scriptHash: string | null): string {
  return `default-src 'none'; script-src 'self'${scriptHash ? ` ${scriptHash}` : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** Every history response: no shared caching, no indexing, no framing, no referrer, no CORS, no inline script. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': historyCsp(null),
});

export const HTML_NO_STORE = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' };
export const TEXT_NO_STORE = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' };

/** The policy of a release page of the code release at `codeBase`: the base policy plus the hash of its import map. */
export function pageCsp(codeBase: string): string {
  return historyCsp(importMapHashSource(codeBase));
}
