// Delivery routes shared by the origin, the Worker's cache and the cache setup.
import { RESERVED_PREFIXES } from './constants.js';

/** Reserved route answered by every site handler. */
export const CACHE_PROBE_PATH = '/__cache-probe';

/** The longest asset prefix `site.yaml` may set (`delivery.assetPrefix`). */
export const ASSET_PREFIX_MAX_LENGTH = 100;

// One segment of a page path, and one that no page path has: it starts with `_`.
const PAGE_SEGMENT = '[a-z0-9]+(?:[-_][a-z0-9]+)*';
const MARKER_SEGMENT = `_${PAGE_SEGMENT}`;

// An asset prefix: page-like segments, then one marker segment. No page can live under it.
const ASSET_PREFIX = new RegExp(`^(?:/${PAGE_SEGMENT})*/${MARKER_SEGMENT}$`);

/**
 * A prefixed asset URL: the prefix, then `/code/…` or `/media/…`. Text, because the Varnish configuration
 * is written from the same expression. Varnish matches a whole address, so a query string alone must not pass
 * for the file after `/media/`.
 */
export const PREFIXED_ASSET_PATTERN = `^((?:/${PAGE_SEGMENT})*/${MARKER_SEGMENT})(/(?:code|media)/[^?#].*)$`;
const PREFIXED_ASSET = new RegExp(PREFIXED_ASSET_PATTERN);

function firstSegmentIsReserved(path: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Why `value` is not an allowed asset prefix (null: it is). A prefix is a path such as `/news/_fw`:
 * lower-case page-like segments, the last one starting with `_` (no page path has such a segment, so
 * an asset URL under the prefix can never be a page).
 */
export function assetPrefixProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'must be a path such as /news/_fw';
  if (value.length > ASSET_PREFIX_MAX_LENGTH) return `is longer than ${ASSET_PREFIX_MAX_LENGTH} characters`;
  if (!ASSET_PREFIX.test(value)) {
    return 'must be a path of lower-case segments whose last segment starts with _, such as /news/_fw';
  }
  if (firstSegmentIsReserved(value)) return 'must not start with a reserved prefix (/code, /media, …)';
  return null;
}

/**
 * The default form (`/code/…`, `/media/…`) of an asset URL under any asset prefix; any other path is
 * returned as it is. Every listener accepts both forms, so the prefix is only a matter of the URLs a
 * page names: the origin needs no setting to route them.
 */
export function unprefixedAssetPath(pathname: string): string {
  const match = PREFIXED_ASSET.exec(pathname);
  if (!match) return pathname;
  const [, prefix, rest] = match;
  const isAllowedPrefix = prefix!.length <= ASSET_PREFIX_MAX_LENGTH && !firstSegmentIsReserved(prefix!);
  return isAllowedPrefix ? rest! : pathname;
}
