// Matching is deliberately separate from page routing. A decoded legacy spelling never becomes a page request.
import { PATH_MAX_LENGTH, PATH_PATTERN, RESERVED_PREFIXES } from './constants.js';
import { CACHE_PROBE_PATH, unprefixedAssetPath } from './delivery-paths.js';

export const REDIRECT_PROBE = '/.well-known/foliwake-redirects';

export type RedirectStatus = 301 | 302 | 308 | 410;

export interface RedirectRule {
  source: string;
  destination: string | null;
  status: RedirectStatus;
  /** An explicit sibling still wins when it was omitted for a missing target. */
  exactOnly?: true;
  /** Concrete matches keep their originating row for inspection. */
  pattern?: string;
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

export function exactRule<T extends RedirectRule>(rules: ReadonlyMap<string, T>, path: string): T | undefined {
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

export const PREFIX_LIMIT = 1000;
const MAX_FOLDERS = 40;

export function isPattern(source: string) {
  return source.includes('*');
}

// A placeholder keeps reserved-route checks on the whole path. Replace by position, never by text.
export function redirectSource(raw: string): string | null {
  if (!isPattern(raw)) return redirectPath(raw);
  if (raw.length > MAX_ADDRESS) return null;
  const match = /^(.*?)\/\*(\.html|\/[^/*]+)?\/?$/u.exec(raw);
  if (!match) return null;
  const folder = match[1]!;
  const depth = folder.split('/').length - 1;
  if (depth > MAX_FOLDERS) return null;
  const normalized = redirectPath(folder + '/x' + (match[2] ?? ''));
  if (!normalized) return null;
  const segments = normalized.split('/');
  segments[depth + 1] = segments[depth + 1]!.replace(/^x/, '*');
  return segments.join('/');
}

export function ruleDestination(source: string, raw: string): string | null {
  const { path, query, fragment } = parts(raw);
  if (!isPattern(path)) return redirectDestination(raw);
  if (!isPattern(source) || raw.length > MAX_ADDRESS || !/\/\*\/?$/.test(path)) return null;
  const folder = path.replace(/\/\*\/?$/, '');
  const sample = redirectDestination(folder + '/x' + query + fragment);
  if (!sample) return null;
  const { path: page, query: search, fragment: hash } = parts(sample);
  if (!PATH_PATTERN.test(page) || page.length > PATH_MAX_LENGTH) return null;
  const pattern = page.slice(0, -1) + '*';
  return source === pattern ? null : pattern + search + hash;
}

export type RuleIndex<T> = ReadonlyMap<string, T> & { suppressed?: ReadonlySet<string> };

function* candidates(path: string) {
  const bare = path.replace(/\/$/, '');
  const last = bare.lastIndexOf('/');
  const suffix = '.html';
  const ending = bare.endsWith(suffix) && bare.length - last - 1 > suffix.length;
  const offsets = [];
  for (let i = 0; i >= 0 && offsets.length <= MAX_FOLDERS; i = bare.indexOf('/', i + 1)) {
    offsets.push(i);
  }
  for (const offset of offsets.reverse()) {
    const start = offset + 1;
    if (start >= bare.length) continue;
    const stem = bare.slice(0, start) + '*';
    if (last > start) yield { key: stem + bare.slice(last), capture: bare.slice(start, last) };
    if (ending) yield { key: stem + suffix, capture: bare.slice(start, -suffix.length) };
    yield { key: stem, capture: bare.slice(start) };
  }
}

function expand(address: string, capture: string) {
  const { path, query, fragment } = parts(address);
  if (!isPattern(path)) return address;
  const folded = capture.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const page = path.slice(0, -1) + folded;
  if (page.length > PATH_MAX_LENGTH || !PATH_PATTERN.test(page)) return;
  const target = page + query + fragment;
  if (redirectDestination(target) === target) return target;
}

/** Only after a page miss, on an eligible normalized path. Never continue past a winning pattern. */
export function matchingRule<T extends RedirectRule>(
  rules: RuleIndex<T>,
  path: string,
  prefixes: RuleIndex<T> = rules,
): T | undefined {
  if (rules.suppressed?.has(path)) return;
  const exact = exactRule(rules, path);
  if (exact) return exact;
  const sibling = otherSlash(path);
  if (rules.has(sibling) || rules.suppressed?.has(sibling)) return;
  const winner = prefixWinner(prefixes, path);
  if (!winner) return;
  const { key, capture } = winner;
  const rule = prefixes.get(key)!;
  const destination = rule.destination === null ? null : expand(rule.destination, capture);
  if (destination === undefined) return;
  return { ...rule, source: path, pattern: key, destination };
}

export function prefixWinner(rules: RuleIndex<RedirectRule>, path: string) {
  for (const candidate of candidates(path)) {
    if (rules.suppressed?.has(candidate.key)) return;
    if (rules.has(candidate.key)) return candidate;
  }
}

// For an uncontested folder, every canonical page capture is a valid request and expands back to its page.
// Exclude potential reserved routes spanning the join, asset markers, special endings and overlong addresses.
export function plainFolderMove({ source, destination }: RedirectRule) {
  if (!source.endsWith('/*') || !destination || !isPattern(parts(destination).path)) return false;
  const folder = source.slice(0, -2);
  if (!PATH_PATTERN.test(folder) || RESERVED.some((path) => path.startsWith(folder + '/'))) return false;
  return Math.max(source.length, destination.length) + PATH_MAX_LENGTH <= MAX_ADDRESS;
}
