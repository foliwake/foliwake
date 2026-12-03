// Page id and URL path rules (§2.2–2.3).

import {
  ID_MAX_LENGTH,
  ID_PATTERN,
  PATH_MAX_LENGTH,
  PATH_PATTERN,
  RESERVED_PREFIXES,
} from '@foliwake/release-formats/constants';

export function isValidId(id: string): boolean {
  return id.length <= ID_MAX_LENGTH && ID_PATTERN.test(id);
}

/** Suggestion for an invalid id (used in `fix` only). */
export function suggestId(id: string): string {
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, ID_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug || 'page';
}

/** The segment rule of PATH_PATTERN in words, for error messages. */
export const PATH_SEGMENT_RULE = 'each segment: lowercase letters and digits, joined by single - or _';

export function isNormalizedPath(path: string): boolean {
  return path.length <= PATH_MAX_LENGTH && PATH_PATTERN.test(path);
}

export function isReservedPath(path: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * §2.3 suggestion algorithm: lowercase, drop query and fragment, collapse `//`,
 * strip a trailing `/` and a `.md`/`.html` suffix, replace a run of other
 * characters with `-` (a run of only `_` becomes one `_`), trim separators at
 * the ends of a segment. Never used to rewrite a path silently; only for `fix` text.
 */
export function normalizePathSuggestion(path: unknown): string {
  let value = String(path).toLowerCase();
  value = value.replace(/[?#].*$/s, '');
  value = value.replace(/\\/g, '/');
  value = value.replace(/\/{2,}/g, '/');
  value = value.replace(/\/+$/, '');
  value = value.replace(/\.(md|html)$/, '');
  const segments = value
    .split('/')
    .map((segment) => segment.replace(/[^a-z0-9]+/g, separatorFor).replace(/^[-_]+|[-_]+$/g, ''))
    .filter((segment) => segment.length > 0);
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

// The single separator that replaces a run of characters outside [a-z0-9].
function separatorFor(run: string): string {
  return /^_+$/.test(run) ? '_' : '-';
}

/** Path part of a path-absolute link (no query, no fragment). */
export function linkPathname(url: string): string {
  return url.replace(/[?#].*$/s, '');
}
