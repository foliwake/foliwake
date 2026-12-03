// Approved-HTTP wrapper for the Google Docs plugin: every network request of
// the plugin goes through `op.fetch` (the engine's approved fetch), and this
// module adds what the plugin itself owes the contract on top of it:
// cancellation and deadline checks before, during and after each request, the
// operation's request budget (`op.limits.maxRequests`), and the mapping of
// Google error responses to SourceErrorCodes. Messages never contain URLs,
// query strings, headers, request bodies, tokens or raw provider bodies.
//
// Rate limits and the engine's shared host rate ledger (the report API of
// the plugin host):
// - Google's documented throttling answers (HTTP 429; 403 or 429 with the
//   reason rateLimitExceeded, userRateLimitExceeded, dailyLimitExceeded,
//   RESOURCE_EXHAUSTED or RATE_LIMIT_EXCEEDED) are recognised here, from a
//   bounded parse of the error body (at most 64 KiB; only the machine-readable
//   reason fields), and reported to the engine with `op.reportRateLimit`
//   tied to exactly that response. Every other 403 stays an access error and
//   is never reported.
// - Scope per reason (see `scopeOf`): per-user limits (userRateLimitExceeded)
//   block the request's account; project-level and unattributed limits block
//   the whole host family ('host') — a conservative approximation of a Google
//   Cloud project's quota, as the contract documents.
// - The reported wait is the server's Retry-After as given (never shortened,
//   never capped), else null (the engine's DEFAULT_RATE_LIMIT_BACKOFF_MS).
//   The plugin passes on the EFFECTIVE wait reportRateLimit returns (every
//   applicable block merged, also longer ones other jobs recorded).
// - A block already in force reaches the plugin as an op.fetch exception with
//   `code: 'SOURCE_RATE_LIMITED'` and `retryAfterMs`; both are passed on
//   unchanged (thrown from beginScan/listItems, or in the page/media result).
import { DEFAULT_RATE_LIMIT_BACKOFF_MS, MAX_REPORTED_RETRY_AFTER_MS } from 'foliwake/plugin-api';

import { redactTemporaryUrls } from './urls.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('foliwake/plugin-api').FetchInit} FetchInit */
/** @typedef {import('foliwake/plugin-api').Origin} Origin */

/** Error bodies larger than this are not parsed (their reasons are unknown). */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * A failure with a documented SourceErrorCode in `code` and a safe message.
 * Operations that return results (checkConnection, readPage, readMedia) turn
 * it into a diagnostic; beginScan/listItems let it propagate, and the engine
 * recognises the documented code of a thrown error (the engine
 * documents this code). `retryable`, `retryAfterMs` and `fix` are used for the plugin's
 * own results only; the engine does not rely on them for thrown errors.
 */
export class SourceFailure extends Error {
  /**
   * @param {string} code
   * @param {string} message safe text: no URL, token or provider body
   * @param {{ retryable?: boolean, retryAfterMs?: number | null, fix?: string | null, origin?: Origin | null }} [options]
   */
  constructor(code, message, options = {}) {
    super(redactTemporaryUrls(message));
    this.name = 'SourceFailure';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.fix = options.fix == null ? null : redactTemporaryUrls(options.fix);
    this.origin = options.origin ?? null;
  }
}

/** @type {WeakMap<OperationContext, { used: number }>} */
const budgets = new WeakMap();

/** Requests this plugin already made under `op`. @param {OperationContext} op */
export function requestsUsed(op) {
  return budgets.get(op)?.used ?? 0;
}

/** Throws SOURCE_CANCELLED / SOURCE_LIMIT_EXCEEDED when the operation must stop. @param {OperationContext} op */
export function checkOperation(op) {
  if (op.signal.aborted) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
  if (Date.now() >= op.deadline) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', 'the operation ran out of time (deadline reached)', { retryable: true, fix: 'Sync fewer documents at once or raise the time limit.' });
}

/**
 * `op.fetch(url, init)` within the operation's budget, deadline and
 * cancellation. `what` names the request for messages ("Drive file metadata").
 * @param {OperationContext} op
 * @param {string} url
 * @param {FetchInit} init
 * @param {string} what
 * @returns {Promise<Response>}
 */
export async function approvedFetch(op, url, init, what) {
  checkOperation(op);
  let budget = budgets.get(op);
  if (!budget) {
    budget = { used: 0 };
    budgets.set(op, budget);
  }
  if (budget.used >= op.limits.maxRequests) {
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the request budget of this operation (${op.limits.maxRequests}) is exhausted`, { retryable: false, fix: 'Sync fewer documents or images at once, or raise the request limit.' });
  }
  budget.used += 1;
  /** @type {(() => void) | null} */
  let cleanup = null;
  const stop = new Promise((_, reject) => {
    const onAbort = () => reject(new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true }));
    const timer = setTimeout(
      () => reject(new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what}: no answer before the operation deadline`, { retryable: true })),
      Math.max(0, op.deadline - Date.now()),
    );
    op.signal.addEventListener('abort', onAbort, { once: true });
    cleanup = () => {
      clearTimeout(timer);
      op.signal.removeEventListener('abort', onAbort);
    };
  });
  try {
    return await Promise.race([op.fetch(url, init), stop]);
  } catch (error) {
    if (error instanceof SourceFailure) throw error;
    if (op.signal.aborted) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
    // A block of the engine's shared host rate ledger (GAQ-14): code and retryAfterMs pass through unchanged.
    if (isRecord(error) && error.code === 'SOURCE_RATE_LIMITED') {
      const ms = error.retryAfterMs;
      throw new SourceFailure('SOURCE_RATE_LIMITED', `${what}: a Google rate limit is in force (recorded by this or another Foliwake job); retry later`, {
        retryable: true,
        retryAfterMs: typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null,
        fix: 'Wait and sync again; sync fewer documents at once.',
      });
    }
    // The approved fetch's own message is safe by contract, but it is not ours to forward.
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the request failed before Google answered`, { retryable: true });
  } finally {
    /** @type {any} */ (cleanup)?.();
  }
}

/**
 * Milliseconds from a Retry-After header (1–10 decimal digits of seconds, or
 * an HTTP date), or null when absent or malformed — the same reading as the
 * engine's ledger. Never capped: a server's wait is never shortened (GAQ-11).
 * @param {Response} response
 * @returns {number | null}
 */
export function retryAfterMs(response) {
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
 * @param {unknown} body
 * @returns {string[]}
 */
export function errorReasons(body) {
  /** @type {string[]} */
  const reasons = [];
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  if (!error) return reasons;
  if (typeof error.status === 'string' && SAFE_TOKEN.test(error.status)) reasons.push(error.status);
  for (const list of [error.errors, error.details]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) if (isRecord(entry) && typeof entry.reason === 'string' && SAFE_TOKEN.test(entry.reason)) reasons.push(entry.reason);
  }
  return reasons;
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Body as JSON, or null; bounded by the approved fetch's response limit. @param {Response} response */
export async function readJson(response) {
  try {
    return /** @type {unknown} */ (JSON.parse(await response.text()));
  } catch {
    return null;
  }
}

/**
 * An error body as JSON, or null: bounded (at most MAX_ERROR_BODY_BYTES are
 * parsed; a larger or unreadable body has no known reasons).
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
export async function readErrorJson(response) {
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_ERROR_BODY_BYTES) return null;
    return /** @type {unknown} */ (JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

/**
 * Google's documented throttling reasons: Drive/Docs v1 `errors[].reason`
 * (https://developers.google.com/workspace/drive/api/guides/handle-errors)
 * and the google.rpc status / ErrorInfo reason of quota errors
 * (RESOURCE_EXHAUSTED, RATE_LIMIT_EXCEEDED). Only in a 403 or 429 answer.
 */
export const THROTTLING_REASONS = Object.freeze(['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'RESOURCE_EXHAUSTED', 'RATE_LIMIT_EXCEEDED']);

/**
 * Whether a Google answer is documented throttling: HTTP 429, or a 403/429
 * whose machine-readable reason is a throttling reason. Not every 403 is
 * throttling (forbidden, insufficientPermissions, domainPolicy, … are not).
 * @param {number} status
 * @param {readonly string[]} reasons
 * @returns {{ daily: boolean } | null}
 */
export function throttlingOf(status, reasons) {
  const daily = reasons.includes('dailyLimitExceeded');
  if (status === 429) return { daily };
  if (status === 403 && reasons.some((r) => THROTTLING_REASONS.includes(r))) return { daily };
  return null;
}

/** Reasons that name a per-user (per-account) limit; everything else is project-level or unattributed. */
const ACCOUNT_REASONS = Object.freeze(['userRateLimitExceeded']);

/**
 * Scope of a report:
 * - 'account' for userRateLimitExceeded alone (Google: the per-user limit);
 * - 'host' for rateLimitExceeded and dailyLimitExceeded (per-project limits),
 *   RESOURCE_EXHAUSTED / RATE_LIMIT_EXCEEDED (quota metrics that do not say
 *   whether the project or the user limit was hit) and a bare 429 — the whole
 *   host family, a conservative approximation of the Cloud project's quota
 *   (it also blocks other projects using the same family).
 * @param {readonly string[]} reasons
 * @returns {'account' | 'host'}
 */
export function scopeOf(reasons) {
  const throttling = reasons.filter((r) => THROTTLING_REASONS.includes(r));
  return throttling.length > 0 && throttling.every((r) => ACCOUNT_REASONS.includes(r)) ? 'account' : 'host';
}

/**
 * Reports documented throttling of `response` to the engine's shared host
 * rate ledger (op.reportRateLimit, GAQ-11): tied to that response, with the
 * server's wait (or null: the engine default) and the scope of `reasons`.
 * Returns the wait to pass on: the EFFECTIVE remaining wait the engine
 * returns; on an engine without the ledger, the server's wait or the default.
 * @param {OperationContext} op
 * @param {Response} response
 * @param {readonly string[]} [reasons]
 * @returns {number}
 */
export function reportThrottling(op, response, reasons = []) {
  const server = retryAfterMs(response);
  if (typeof op.reportRateLimit !== 'function') return server ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;
  // A wait beyond what the engine accepts: null (the engine then keeps the response's own Retry-After).
  const reported = server !== null && server <= MAX_REPORTED_RETRY_AFTER_MS ? server : null;
  return op.reportRateLimit(response, { retryAfterMs: reported, scope: scopeOf(reasons) }).retryAfterMs;
}

/**
 * A SourceFailure for a non-2xx Google API response; documented throttling
 * is reported to the engine's ledger first. `what` names the resource,
 * `notFound` the text for a 404.
 * @param {OperationContext} op
 * @param {Response} response
 * @param {string} what
 * @param {{ notFound?: string, fix404?: string, fix403?: string }} [texts]
 */
export async function failureFor(op, response, what, texts = {}) {
  const status = response.status;
  const reasons = errorReasons(await readErrorJson(response));
  const has = (/** @type {string} */ r) => reasons.includes(r);
  const reasonText = reasons.length ? ` (${[...new Set(reasons)].join(', ')})` : '';
  if (status >= 300 && status < 400) {
    return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: unexpected redirect (HTTP ${status}); credentialed requests are never redirected`, { retryable: false });
  }
  const throttled = throttlingOf(status, reasons);
  if (throttled) {
    const wait = reportThrottling(op, response, reasons);
    if (throttled.daily) {
      return new SourceFailure('SOURCE_RATE_LIMITED', `${what}: the daily Google API quota is exhausted${reasonText}`, { retryable: false, retryAfterMs: wait, fix: 'Raise the "Queries per day" quota of the Google Cloud project or sync tomorrow.' });
    }
    return new SourceFailure('SOURCE_RATE_LIMITED', `${what}: Google rate-limited the request (HTTP ${status})${reasonText}`, { retryable: true, retryAfterMs: wait, fix: 'Wait and sync again; sync fewer documents at once.' });
  }
  if (status === 401) {
    return new SourceFailure('SOURCE_UNAUTHORIZED', `${what}: Google refused the access token (HTTP 401)${reasonText}`, { retryable: false, fix: 'Check the credential references of this source; the key or refresh token may be revoked or expired.' });
  }
  if (status === 403) {
    return new SourceFailure('SOURCE_FORBIDDEN', `${what}: access denied (HTTP 403)${reasonText}`, { retryable: false, fix: texts.fix403 ?? 'Share the folder or document with the service account (Viewer is enough) or the authorizing user, and enable the Google Docs and Drive APIs for the project.' });
  }
  if (status === 404) {
    return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: ${texts.notFound ?? 'not found, or not shared with this source'} (HTTP 404)`, { retryable: false, fix: texts.fix404 ?? 'Check the ID and share it with the service account or the authorizing user.' });
  }
  if (status >= 500) {
    return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Google is unavailable (HTTP ${status})${reasonText}`, { retryable: true, retryAfterMs: retryAfterMs(response) });
  }
  return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: unexpected answer (HTTP ${status})${reasonText}`, { retryable: false });
}
