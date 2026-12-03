// Every request of the drupal plugin goes through `op.fetch`, the engine's
// approved fetch (address policy, redirects, budgets, retries, the shared
// host rate ledger). This module adds the plugin's own part: cancellation and
// deadline checks, JSON:API responses as data, and the mapping of Drupal
// answers to documented SourceErrorCodes. Messages name no URL path, query,
// header, credential or response body.
//
// Throttling: Drupal (or a proxy in front of it) signals throttling with 429,
// or 503 with Retry-After. The engine's ledger reads both from the response
// headers itself, so the plugin never calls `op.reportRateLimit` (it is only
// for provider-specific throttling the engine cannot see; Drupal has none).
// A block already in force reaches the plugin as an op.fetch error with
// code SOURCE_RATE_LIMITED and retryAfterMs, passed through unchanged.

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').FetchInit} FetchInit
 */

/**
 * Waiting time (ms) for a throttling answer without a usable Retry-After —
 * the engine ledger's DEFAULT_BACKOFF_MS (60 s), mirrored here because the
 * public plugin API does not export it yet (a later release exports the constant).
 */
export const DEFAULT_RETRY_AFTER_MS = 60_000;

/** A failure with a documented code and a safe message. */
export class SourceFailure extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, retryAfterMs?: number | null, fix?: string | null }} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SourceFailure';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.fix = options.fix ?? null;
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {OperationContext} op */
export function checkOperation(op) {
  if (op.signal.aborted) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
  if (Date.now() >= op.deadline) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', 'the operation ran out of time (deadline reached)', { retryable: true });
}

/**
 * Retry-After in ms from now, parsed exactly like the engine ledger
 * (parseRetryAfter): 1–10 decimal digits are seconds, otherwise an HTTP date;
 * anything else (negative, fractional, 11+ digits, junk) is malformed → null.
 * Never shortened or capped: the server's wait is reported as given.
 * @param {Response} response
 */
export function retryAfterOf(response) {
  const value = response.headers.get('retry-after');
  if (value === null) return null;
  const text = value.trim();
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (!/[a-z]/i.test(text) || !Number.isFinite(date)) return null;
  return Math.max(0, date - Date.now());
}

/**
 * op.fetch with the plugin's checks. Errors thrown by op.fetch keep a
 * documented code (a ledger block: SOURCE_RATE_LIMITED + retryAfterMs);
 * others become SOURCE_UNAVAILABLE / SOURCE_LIMIT_EXCEEDED / SOURCE_CANCELLED
 * with the approved fetch's own message (scheme, host and port only).
 * @param {OperationContext} op
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {string} what what is requested, for messages ("the article list")
 */
export async function get(op, url, headers, what) {
  checkOperation(op);
  try {
    return await op.fetch(url, { method: 'GET', headers });
  } catch (error) {
    if (op.signal.aborted) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : null;
    if (code === 'SOURCE_RATE_LIMITED') {
      const after = isRecord(error) && typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
      throw new SourceFailure('SOURCE_RATE_LIMITED', `${what}: the Drupal host is rate limited; retry later`, { retryable: true, retryAfterMs: after });
    }
    const message = error instanceof Error ? error.message : '';
    if (/more than \d+ requests|download limit|deadline|bytes \(limit|response exceeds/.test(message)) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what}: ${message}`, { retryable: false });
    if (/cancel/.test(message)) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
    const fix = /non-public address/.test(message) ? 'The Drupal host has a private address: the operator must list it in this source\'s operator.allowPrivateHosts.' : null;
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: ${message || 'the request failed'}`, { retryable: message.startsWith('fetch failed') || message === '', fix });
  }
}

/**
 * Releases a response body that is not read (never awaited: a body that is
 * a tee'd branch would wait for its sibling).
 * @param {Response} response
 */
export function discard(response) {
  response.body?.cancel().catch(() => {});
}

/**
 * The error a non-2xx Drupal answer means (404 is the caller's to interpret).
 * @param {Response} response
 * @param {string} what
 * @returns {SourceFailure}
 */
export function failureOf(response, what) {
  const status = response.status;
  const after = retryAfterOf(response);
  if (status === 429 || (status === 503 && after !== null)) {
    return new SourceFailure('SOURCE_RATE_LIMITED', `${what}: Drupal answered ${status} (throttled); retry later`, { retryable: true, retryAfterMs: after ?? DEFAULT_RETRY_AFTER_MS });
  }
  if (status === 401) return new SourceFailure('SOURCE_UNAUTHORIZED', `${what}: Drupal refused the credentials (401)`, { fix: 'Check the user name and password the source\'s credential references name, and that the basic_auth module is enabled.' });
  if (status === 403) return new SourceFailure('SOURCE_FORBIDDEN', `${what}: Drupal denied access (403)`, { fix: 'Give the reading role "access content" and JSON:API read access to articles, media and files.' });
  if (status === 404) return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: not found (404)`, { fix: 'Check the site address, the JSON:API module and the language prefixes.' });
  if (status === 406 || status === 415) return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the address does not answer as Drupal JSON:API (${status})`, { fix: 'Check the site address and that the JSON:API module is enabled.' });
  if (status >= 300 && status < 400) return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Drupal answered with a redirect (${status}), which is not followed`, { fix: 'Configure the final site address (scheme, host and language prefixes) so that no redirect is needed.' });
  if (status >= 500) return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Drupal answered ${status}`, { retryable: true, retryAfterMs: after });
  return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: unexpected answer ${status}`, { retryable: false });
}

/**
 * A JSON:API document, or a SOURCE_UNAVAILABLE failure for anything else.
 * @param {Response} response
 * @param {string} what
 * @returns {Promise<Record<string, any>>}
 */
export async function readDocument(response, what) {
  const type = response.headers.get('content-type') ?? '';
  if (!/^application\/(vnd\.api\+)?json\b/i.test(type)) throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not JSON:API (${type.split(';')[0] || 'no content type'})`, { fix: 'Check the site address and that the JSON:API module is enabled.' });
  /** @type {unknown} */
  let body;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not valid JSON`, { retryable: true });
  }
  if (!isRecord(body)) throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not a JSON:API document`, { retryable: true });
  return body;
}
