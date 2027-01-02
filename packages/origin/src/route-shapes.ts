// What a request URL looks like, judged by its text alone.
import type { IncomingMessage } from 'node:http';

import { RESERVED_PREFIXES } from '@foliwake/release-formats/constants';
import { unprefixedAssetPath } from '@foliwake/release-formats/delivery-paths';

// Query indexes (docs/contracts/releases-delivery.md).
// Index targets end in `.json`; page paths never contain a dot (content PATH_PATTERN), so a
// `.json` path outside /code/ and /media/ is never a page.
const INDEX_TARGET = /^(?:\/[a-z0-9_-][a-z0-9._-]*)+\.json$/; // query.ts targetProblem() segments

/**
 * A path that can only be an index target: `.json`, outside the reserved prefixes
 * (code JSON is under /code/).
 */
export function isIndexPath(pathname: string): boolean {
  const isReserved = RESERVED_PREFIXES.some((prefix) => pathname.startsWith(`${prefix}/`));
  return INDEX_TARGET.test(pathname) && !isReserved;
}

/** Whether a URL has the shape of a committed code or media file. */
export function isAssetRoute(pathname: string): boolean {
  const [, area, ...rest] = pathname.split('/');
  const isCodeFile = area === 'code' && rest.length >= 2;
  const isMediaFile = area === 'media' && rest.length === 1;
  return isCodeFile || isMediaFile;
}

/** The extensions of the private key class's objects (image originals and what is derived from them). */
const PRIVATE_KEY_EXTENSIONS = 'jpg|png|webp|gif|avif|svg';
// An original, `private/<sha256>.<ext>`, or a derived object below `private/derived/` named by an original's hash.
const DERIVED_OBJECT = 'derived/(?:[a-z0-9._-]+/)*[0-9a-f]{64}(?:/[a-z0-9._-]+)*';
const PRIVATE_KEY_ROUTE = new RegExp(`^/private/(?:[0-9a-f]{64}|${DERIVED_OBJECT})\\.(?:${PRIVATE_KEY_EXTENSIONS})$`);

/**
 * Whether a URL has the shape of a key of the private class (docs/contracts/media-catalog.md §8): no origin serves one,
 * and it is answered `404 no-store` before anything is read. No page has such a path (page paths have no dot), nor
 * any query index (`.json`) or sitemap (`.xml`): those stay served under `/private/` as anywhere else.
 */
export function isPrivateKeyRoute(pathname: string): boolean {
  return PRIVATE_KEY_ROUTE.test(pathname);
}

/**
 * The path of a request URL, without its query and fragment. An asset URL under an asset prefix
 * (`/news/_fw/media/…`) is its default form (`/media/…`): every check, from access to the emergency
 * restrictions, sees the one form.
 */
export function requestPathname(req: IncomingMessage): string {
  return unprefixedAssetPath((req.url ?? '/').split(/[?#]/, 1)[0] || '/');
}

/** The query text of a request URL, empty when it has none. */
export function requestQuery(req: IncomingMessage): string {
  const url = req.url ?? '';
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? '' : url.slice(queryStart + 1).split('#', 1)[0];
}
