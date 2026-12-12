// Google throttling answers and the engine's shared host rate ledger: the Retry-After wait, the machine-readable
// reasons of an error body, whether an answer is documented throttling, the scope of a block, and the report to
// the engine (`op.reportRateLimit`). The rules are described at reportThrottling.
import { DEFAULT_RATE_LIMIT_BACKOFF_MS, MAX_REPORTED_RETRY_AFTER_MS } from 'foliwake/plugin-api';
import type { OperationContext } from 'foliwake/plugin-api';

import { isRecord } from './json.js';

/**
 * Milliseconds from a Retry-After header (1–10 decimal digits of seconds, or
 * an HTTP date), or null when absent or malformed — the same reading as the
 * engine's ledger. Never capped: a server's wait is never shortened (GAQ-11).
 */
export function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (header === null) return null;
  const text = header.trim();
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (!/[a-z]/i.test(text) || !Number.isFinite(date)) return null;
  return Math.max(0, date - Date.now());
}

const SAFE_TOKEN = /^[A-Za-z_]{1,64}$/;

/**
 * The machine-readable reason(s) of a Google error body (Drive `errors[].reason`,
 * google.rpc `status`, ErrorInfo `reason`), filtered to safe identifiers.
 * The human `message` of the body is never used.
 */
export function errorReasons(body: unknown): string[] {
  const reasons: string[] = [];
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  if (!error) return reasons;
  if (typeof error.status === 'string' && SAFE_TOKEN.test(error.status)) reasons.push(error.status);
  for (const list of [error.errors, error.details]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isRecord(entry) && typeof entry.reason === 'string' && SAFE_TOKEN.test(entry.reason)) {
        reasons.push(entry.reason);
      }
    }
  }
  return reasons;
}

/**
 * Google's documented throttling reasons: Drive/Docs v1 `errors[].reason`
 * (https://developers.google.com/workspace/drive/api/guides/handle-errors)
 * and the google.rpc status / ErrorInfo reason of quota errors
 * (RESOURCE_EXHAUSTED, RATE_LIMIT_EXCEEDED). Only in a 403 or 429 answer.
 */
export const THROTTLING_REASONS: readonly string[] = Object.freeze([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'RESOURCE_EXHAUSTED',
  'RATE_LIMIT_EXCEEDED',
]);

/**
 * Whether a Google answer is documented throttling: HTTP 429, or a 403/429
 * whose machine-readable reason is a throttling reason. Not every 403 is
 * throttling (forbidden, insufficientPermissions, domainPolicy, … are not).
 */
export function throttlingOf(status: number, reasons: readonly string[]): { daily: boolean } | null {
  const daily = reasons.includes('dailyLimitExceeded');
  if (status === 429) return { daily };
  if (status === 403 && reasons.some((r) => THROTTLING_REASONS.includes(r))) return { daily };
  return null;
}

/** Reasons that name a per-user (per-account) limit; everything else is project-level or unattributed. */
const ACCOUNT_REASONS: readonly string[] = Object.freeze(['userRateLimitExceeded']);

/**
 * Scope of a report:
 * - 'account' for userRateLimitExceeded alone (Google: the per-user limit);
 * - 'host' for rateLimitExceeded and dailyLimitExceeded (per-project limits),
 *   RESOURCE_EXHAUSTED / RATE_LIMIT_EXCEEDED (quota metrics that do not say
 *   whether the project or the user limit was hit) and a bare 429 — the whole
 *   host family, a conservative approximation of the Cloud project's quota
 *   (it also blocks other projects using the same family).
 */
export function scopeOf(reasons: readonly string[]): 'account' | 'host' {
  const throttling = reasons.filter((r) => THROTTLING_REASONS.includes(r));
  return throttling.length > 0 && throttling.every((r) => ACCOUNT_REASONS.includes(r)) ? 'account' : 'host';
}

/**
 * Reports documented throttling of `response` to the engine's shared host
 * rate ledger (op.reportRateLimit, GAQ-11): tied to that response, with the
 * server's wait (or null: the engine default) and the scope of `reasons`.
 * Returns the wait to pass on: the EFFECTIVE remaining wait the engine
 * returns; on an engine without the ledger, the server's wait or the default.
 *
 * Rules:
 * - Google's documented throttling answers (HTTP 429; 403 or 429 with the
 *   reason rateLimitExceeded, userRateLimitExceeded, dailyLimitExceeded,
 *   RESOURCE_EXHAUSTED or RATE_LIMIT_EXCEEDED) are recognised from a
 *   bounded parse of the error body (at most 64 KiB; only the machine-readable
 *   reason fields), and reported tied to exactly that response. Every other 403
 *   stays an access error and is never reported.
 * - Scope per reason (see `scopeOf`): per-user limits (userRateLimitExceeded)
 *   block the request's account; project-level and unattributed limits block
 *   the whole host family ('host') — a conservative approximation of a Google
 *   Cloud project's quota, as the contract documents.
 * - The reported wait is the server's Retry-After as given (never shortened,
 *   never capped), else null (the engine's DEFAULT_RATE_LIMIT_BACKOFF_MS).
 *   The plugin passes on the EFFECTIVE wait reportRateLimit returns (every
 *   applicable block merged, also longer ones other jobs recorded).
 * - A block already in force reaches the plugin as an op.fetch exception with
 *   `code: 'SOURCE_RATE_LIMITED'` and `retryAfterMs`; both are passed on
 *   unchanged (thrown from beginScan/listItems, or in the page/media result).
 */
export function reportThrottling(op: OperationContext, response: Response, reasons: readonly string[] = []): number {
  const server = retryAfterMs(response);
  if (typeof op.reportRateLimit !== 'function') return server ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;
  // A wait beyond what the engine accepts: null (the engine then keeps the response's own Retry-After).
  const reported = server !== null && server <= MAX_REPORTED_RETRY_AFTER_MS ? server : null;
  return op.reportRateLimit(response, { retryAfterMs: reported, scope: scopeOf(reasons) }).retryAfterMs;
}
