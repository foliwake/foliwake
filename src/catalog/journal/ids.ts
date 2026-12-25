// New ids of the catalog (docs/contracts/media-catalog.md §1, §3): items, epochs and requests, each a prefix and
// random characters of lower-case Crockford base32. An id is made once and never used again.
import { randomBytes } from 'node:crypto';

import type { CatalogScope } from './types.js';

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
const RANDOM_LENGTH = 20;
const REQUEST_SUFFIX_LENGTH = 12;

/** The first `count` of `bytes` as characters of the alphabet: 5 bits of each. */
export const crockford = (bytes: Uint8Array, count: number): string =>
  Array.from(bytes.subarray(0, count), (byte) => CROCKFORD[byte & 31]).join('');

/** `count` random characters of the alphabet: 5 bits each. */
export const randomCharacters = (count: number): string => crockford(randomBytes(count), count);

/** A new item id of a scope: `as_` for the files of a site, `ao_` for the library. */
export function newItemId(scope: CatalogScope): string {
  return `${'site' in scope ? 'as_' : 'ao_'}${randomCharacters(RANDOM_LENGTH)}`;
}

/** A new epoch id. */
export const newEpochId = (): string => `ep_${randomCharacters(RANDOM_LENGTH)}`;

/** A time to the second, in the form of `request.at` (`2026-01-05T09:00:00Z`). */
export function requestTime(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** A new request id for `at` (a time of `requestTime`): the client makes it once and repeats it on every retry. */
export function newRequestId(at: string): string {
  return `rq_${at.replace(/[-:]/g, '')}_${randomCharacters(REQUEST_SUFFIX_LENGTH)}`;
}
