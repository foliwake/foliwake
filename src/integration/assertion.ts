// Actor assertion (provisional): Drupal signs which user
// asked for which action on which pages, so a leaked request body cannot be
// replayed for another user, action or page set, nor after its maximum age.
//
//   message   = connectionId | kind | uid | pages | iat
//   pages     = "<uuid>:<lang>" of every page, plus "page:<pageId>" of every explicitly
//               selected related page (publish-reviewed, §10), sorted (UTF-16 code
//               units), joined by ","
//   iat       = whole seconds since the Unix epoch (decimal)
//   assertion = lowercase hex HMAC-SHA256(key = service token, message)
//
// kind is the command kind (`update-preview`, `publish-reviewed`) or
// `confirm` for POST /reviews/{targetId}/confirm (pages: the target's pages).
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { PageRef } from './store.js';

/** Clock skew tolerated for an `iat` in the future (seconds). */
export const ASSERTION_FUTURE_SKEW_SECONDS = 30;

export type AssertionKind = 'update-preview' | 'publish-reviewed' | 'confirm';

export function assertionMessage(connectionId: string, kind: AssertionKind, uid: string, pages: readonly PageRef[], iat: number, related: readonly string[] = []): string {
  const list = [...pages.map((p) => `${p.uuid}:${p.lang}`), ...related.map((id) => `page:${id}`)].sort();
  return [connectionId, kind, uid, list.join(','), String(iat)].join('|');
}

export function signAssertion(token: string, connectionId: string, kind: AssertionKind, uid: string, pages: readonly PageRef[], iat: number, related: readonly string[] = []): string {
  return createHmac('sha256', token).update(assertionMessage(connectionId, kind, uid, pages, iat, related), 'utf8').digest('hex');
}

export type AssertionProblem = 'ASSERTION_INVALID' | 'ASSERTION_EXPIRED';

/** null when valid; otherwise why not (the caller answers 403). */
export function verifyAssertion({
  token,
  connectionId,
  kind,
  uid,
  pages,
  related = [],
  iat,
  assertion,
  maxAgeSeconds,
  nowMs,
}: {
  token: string;
  connectionId: string;
  kind: AssertionKind;
  uid: string;
  pages: readonly PageRef[];
  related?: readonly string[];
  iat: unknown;
  assertion: unknown;
  maxAgeSeconds: number;
  nowMs: number;
}): AssertionProblem | null {
  if (typeof assertion !== 'string' || !/^[0-9a-f]{64}$/.test(assertion)) return 'ASSERTION_INVALID';
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) return 'ASSERTION_INVALID';
  const expected = Buffer.from(signAssertion(token, connectionId, kind, uid, pages, iat, related), 'hex');
  const given = Buffer.from(assertion, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'ASSERTION_INVALID';
  const age = Math.floor(nowMs / 1000) - iat;
  if (age > maxAgeSeconds || age < -ASSERTION_FUTURE_SKEW_SECONDS) return 'ASSERTION_EXPIRED';
  return null;
}
