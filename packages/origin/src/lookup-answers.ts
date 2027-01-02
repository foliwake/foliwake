// The answers of a lookup (docs/contracts/releases-delivery.md §3.10): JSON in every case, its caching, and the errors
// an app decides by.
import { LOOKUP_LIMITS } from '@foliwake/release-formats/lookups';
import { canonicalBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';

import { cacheTagHeader } from './cache-tags.js';
import type { HandlerState } from './handler-state.js';
import { ifNoneMatchMatches } from './indexes.js';
import { type Exchange, send, sendParts } from './responses.js';
import { requestPathname } from './route-shapes.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

/** A version never changes, so a day: not `immutable`, because a version can be withdrawn. */
const OF_A_VERSION = { 'Cache-Control': 'public, max-age=86400', 'CDN-Cache-Control': 'max-age=86400' };
const OF_THE_CURRENT = {
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=300, stale-if-error=86400',
};
const SHORT = { 'Cache-Control': 'public, max-age=0', 'CDN-Cache-Control': 'max-age=60' };
const NOT_KEPT = { 'Cache-Control': 'no-store' };

const ERRORS = {
  bad_keys: [400, NOT_KEPT, '`keys` is one list of 1 to 100 keys, separated by commas'],
  list_too_large: [400, NOT_KEPT, `a list has at most ${LOOKUP_LIMITS.fileBytes} bytes; ask for fewer records`],
  not_published: [404, SHORT, 'nothing is published here now'],
  not_served: [404, NOT_KEPT, 'lookups are not answered at this address'],
  unknown_version: [404, NOT_KEPT, 'this version was never published here'],
  unknown_language: [404, SHORT, 'this version has no such language'],
  unknown_scope: [404, SHORT, 'this version has no such scope'],
  unknown_key: [404, SHORT, 'this version has no such record'],
  withdrawn: [410, NOT_KEPT, 'this version was withdrawn'],
  unavailable: [503, { ...NOT_KEPT, 'Retry-After': '30' }, 'the data cannot be read now; try again'],
} as const;

export type LookupErrorCode = keyof typeof ERRORS;

const tagged = (state: HandlerState, exchange: Exchange) => cacheTagHeader(state.site, requestPathname(exchange.req));

export function answerLookupError(
  state: HandlerState,
  exchange: Exchange,
  code: LookupErrorCode,
  more: Record<string, string> = {},
): void {
  const [status, caching, message] = ERRORS[code];
  const body = Buffer.from(JSON.stringify({ error: { code, message } }), 'utf8');
  const tags = caching === SHORT ? tagged(state, exchange) : {};
  send(state, exchange, status, { ...JSON_HEADERS, ...caching, ...tags, ...more, 'Content-Length': body.length }, body);
}

/** A delivery that does not answer lookups says so, and neither reads nor tells anything of them. */
export function answerLookupUnsupported(state: HandlerState, exchange: Exchange) {
  answerLookupError(state, exchange, 'not_served', { 'X-Lookup-Unavailable': 'delivery' });
}

/** `of`: what the bytes depend on, as the entity tag names it. */
export interface LookupAnswer {
  of: unknown;
  /** The body, one after another: stored bytes as they are kept in memory. */
  parts: readonly Buffer[];
}

export const lengthOf = (parts: readonly Buffer[]): number => parts.reduce((sum, part) => sum + part.length, 0);

function answerJson(
  state: HandlerState,
  exchange: Exchange,
  { of, parts }: LookupAnswer,
  caching: Record<string, string>,
): void {
  const etag = `"l1-${sha256Hex(canonicalBytes(of))}"`;
  const headers = { ...JSON_HEADERS, ...caching, ...tagged(state, exchange), ETag: etag };
  if (ifNoneMatchMatches(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  sendParts(state, exchange, { ...headers, 'Content-Length': lengthOf(parts) }, parts);
}

export const answerOfVersion = (state: HandlerState, exchange: Exchange, answer: LookupAnswer): void =>
  answerJson(state, exchange, answer, OF_A_VERSION);

export const answerCurrent = (
  state: HandlerState,
  exchange: Exchange,
  generation: number,
  answer: LookupAnswer,
): void => answerJson(state, exchange, answer, { ...OF_THE_CURRENT, 'X-Site-Generation': String(generation) });
