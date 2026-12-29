// Matching is deliberately separate from page routing. A decoded legacy spelling never becomes a page request.
import { PATH_PATTERN, RESERVED_PREFIXES } from './constants.js';
import { CACHE_PROBE_PATH, unprefixedAssetPath } from './delivery-paths.js';

export const REDIRECT_PROBE = '/.well-known/foliwake-redirects';

export type RedirectStatus = 301 | 302 | 308 | 410;

export interface RedirectRule {
  source: string;
  destination: string | null;
  status: RedirectStatus;
  /** An explicit sibling still wins when it was omitted for a missing target. */
  exactOnly?: true;
}

const RESERVED = [
  ...RESERVED_PREFIXES,
  '/private',
  '/_foliwake',
  '/.well-known',
  CACHE_PROBE_PATH,
  '/redirects/sha256',
];
const SPECIAL = /(?:\.json|\.md|\.plain\.html|^\/favicon\.ico|\.xml)$/;
const UNSAFE = /[\p{Cc}\p{Cs}\\]/u;
const MAX_ADDRESS = 2048;

function segmentOf(raw: string): string {
  const value = decodeURIComponent(raw).normalize('NFC');
  if (value === '.' || value === '..' || /[/*]/.test(value) || UNSAFE.test(value)) throw new URIError();
  return encodeURIComponent(value);
}

export function redirectPath(raw: string): string | null {
  if (raw.length > MAX_ADDRESS || !raw.startsWith('/') || raw.includes('//') || /[?#]/.test(raw)) return null;
  try {
    const path = raw.split('/').map(segmentOf).join('/');
    const bare = path.replace(/\/$/, '');
    if (path.length > MAX_ADDRESS || SPECIAL.test(bare) || unprefixedAssetPath(path) !== path) return null;
    if (RESERVED.some((prefix) => bare === prefix || bare.startsWith(prefix + '/'))) return null;
    return path;
  } catch {
    return null;
  }
}

// The origin refuses alternate encodings of page names before a store read.
export function requestRedirectPath(raw: string): string | null {
  const path = redirectPath(raw);
  return path && raw.includes('%') && PATH_PATTERN.test(path) ? null : path;
}

export function otherSlash(path: string): string {
  if (path === '/') return path;
  return path.endsWith('/') ? path.slice(0, -1) : path + '/';
}

export function matchingRule<T extends RedirectRule>(rules: ReadonlyMap<string, T>, path: string): T | undefined {
  const exact = rules.get(path);
  if (exact) return exact;
  const sibling = rules.get(otherSlash(path));
  return sibling?.exactOnly ? undefined : sibling;
}

export function parts(address: string) {
  const hash = address.indexOf('#');
  const before = hash < 0 ? address : address.slice(0, hash);
  const question = before.indexOf('?');
  return {
    path: question < 0 ? before : before.slice(0, question),
    query: question < 0 ? '' : before.slice(question),
    fragment: hash < 0 ? '' : address.slice(hash),
  };
}

function suffix(text: string): string {
  if (UNSAFE.test(decodeURIComponent(text))) throw new URIError();
  // Keep existing escapes and query separators. Encode non-ASCII and whitespace for HTTP headers.
  return text.replace(/[^!-~]/gu, (char) => encodeURIComponent(char));
}

export function redirectDestination(address: string): string | null {
  if (address.length > MAX_ADDRESS) return null;
  const { path, query, fragment } = parts(address);
  const normalized = redirectPath(path);
  if (!normalized) return null;
  try {
    const result = normalized + suffix(query) + suffix(fragment);
    return result.length <= MAX_ADDRESS ? result : null;
  } catch {
    return null;
  }
}

/** A later destination overrides an earlier query or fragment only when it supplies that part. */
export function withInheritedParts(destination: string, previous: string): string {
  const next = parts(destination);
  const prior = parts(previous);
  return next.path + (next.query || prior.query) + (next.fragment || prior.fragment);
}

export function redirectLocation(destination: string, request: string): string {
  const { query } = parts(request);
  if (!query || parts(destination).query) return destination;
  try {
    return withInheritedParts(destination, suffix(query));
  } catch {
    return destination;
  }
}
