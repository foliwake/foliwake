// The value grammar of the catalog journal (docs/contracts/media-catalog.md §1, §2.1, §3): ids, paths, times,
// digests and scopes. Every predicate takes `unknown`: a record read from a store is checked before it is typed,
// and a value of another JSON type is never converted into the one the contract names.
import { type Digest, digestRecord } from '../../shared/canonical.js';

/** A record that is not part of this journal, or that this reader cannot read (contract §4.3). */
export class CatalogIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogIntegrityError';
  }
}

/** A value as a message shows it, never by its own `toString`: a JSON object may carry one that is no function. */
export function shown(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '(a value that cannot be shown)';
  }
}

/** How deep a record of the journal may nest: entries need six levels; anything far deeper is malformed. */
export const MAX_RECORD_DEPTH = 32;

/** True when `value` nests no deeper than `limit` arrays and objects; walked without recursion. */
export function nestsWithin(value: unknown, limit: number): boolean {
  const pending: [unknown, number][] = [[value, 0]];
  while (pending.length > 0) {
    const [current, depth] = pending.pop()!;
    if (current === null || typeof current !== 'object') continue;
    if (depth >= limit) return false;
    for (const child of Object.values(current)) pending.push([child, depth + 1]);
  }
  return true;
}

/**
 * The digest of a record read from the journal. Canonical JSON refuses some JSON values (a fraction), and a record
 * that nests too deep would overflow its serializer; in a record of the journal both are integrity failures. Only
 * these are translated: an error of the store stays what it is.
 */
export function digestOf(record: unknown, what: string): Digest {
  if (!nestsWithin(record, MAX_RECORD_DEPTH)) {
    throw new CatalogIntegrityError(`${what} nests deeper than ${MAX_RECORD_DEPTH} levels`);
  }
  try {
    return digestRecord(record);
  } catch (error) {
    if (error instanceof TypeError) throw new CatalogIntegrityError(`${what} is not canonical JSON: ${error.message}`);
    throw error;
  }
}

const ALPHABET = '[0-9a-hjkmnp-tv-z]';
const SITE_ITEM_ID = new RegExp(`^as_${ALPHABET}{20}$`);
const LIBRARY_ITEM_ID = new RegExp(`^ao_${ALPHABET}{20}$`);
const EPOCH_ID = new RegExp(`^ep_${ALPHABET}{20}$`);
const REQUEST_ID = new RegExp(`^rq_(\\d{8}T\\d{6}Z)_${ALPHABET}{12}$`);
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SEGMENT = /^[a-z0-9][a-z0-9_-]*$/;
const ORIGINAL_EXT = /^[a-z0-9]{1,16}$/;
const PATH_MAX = 200;
const PATH_SEGMENTS_MAX = 10;

export const isString = (value: unknown): value is string => typeof value === 'string';
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
export const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** True when `value` is an object with exactly these own keys. */
export function sameKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
}

export const isDigest = (value: unknown): value is Digest => isString(value) && DIGEST.test(value);
export const isSha256 = (value: unknown): value is string => isString(value) && SHA256.test(value);
/** The extension a file of the kind `file` had, without its dot (contract §4.1). */
export const isOriginalExt = (value: unknown): value is string => isString(value) && ORIGINAL_EXT.test(value);
export const isEpochId = (value: unknown): value is string => isString(value) && EPOCH_ID.test(value);

/** True for a path of contract §1: one to ten segments joined by `/`, at most 200 characters. */
export function isPath(value: unknown): value is string {
  if (!isString(value) || value.length > PATH_MAX) return false;
  const segments = value.split('/');
  return segments.length <= PATH_SEGMENTS_MAX && segments.every((segment) => SEGMENT.test(segment));
}

/** `site` or `library`: the kind of scope a record names; null when it names neither. */
export function scopeKind(scope: unknown): 'site' | 'library' | null {
  if (sameKeys(scope, ['org', 'site']) && isString(scope.org) && isString(scope.site)) return 'site';
  if (sameKeys(scope, ['library', 'org']) && isString(scope.org) && scope.library === true) return 'library';
  return null;
}

/** True for an item id of a scope of this kind (`as_` for a site, `ao_` for the library). */
export function isItemIdOf(kind: 'site' | 'library', value: unknown): value is string {
  return isString(value) && (kind === 'site' ? SITE_ITEM_ID : LIBRARY_ITEM_ID).test(value);
}

/** The time a request id carries, in the form of `request.at`; null when the id is not one. */
export function timeOfRequestId(id: unknown): string | null {
  const match = isString(id) ? REQUEST_ID.exec(id) : null;
  if (!match) return null;
  const stamp = match[1]!;
  const day = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
  return `${day}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
}

/** True for a real UTC time to the second (`2026-01-05T09:00:00Z`). */
export function isTime(value: unknown): value is string {
  if (!isString(value) || !TIME.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value.replace('Z', '.000Z');
}
