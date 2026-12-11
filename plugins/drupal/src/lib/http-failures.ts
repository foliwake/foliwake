// Drupal's HTTP answers as documented SourceErrorCodes. Throttling: Drupal (or a proxy in front of it)
// signals it with 429, or 503 with Retry-After. The engine's ledger reads both from the response headers
// itself, so the plugin never calls `op.reportRateLimit` (it is only for provider-specific throttling the
// engine cannot see; Drupal has none). A block already in force reaches the plugin as an op.fetch error
// with code SOURCE_RATE_LIMITED and retryAfterMs, passed through unchanged (http.ts).
import { SourceFailure } from './source-failure.js';

/**
 * Waiting time (ms) for a throttling answer without a usable Retry-After —
 * the engine ledger's DEFAULT_BACKOFF_MS (60 s), mirrored here because the
 * public plugin API does not export it yet (a later release exports the constant).
 */
export const DEFAULT_RETRY_AFTER_MS = 60_000;

const CREDENTIALS_FIX =
  "Check the user name and password the source's credential references name, " +
  'and that the basic_auth module is enabled.';
const ACCESS_FIX = 'Give the reading role "access content" and JSON:API read access to articles, media and files.';
const NOT_FOUND_FIX = 'Check the site address, the JSON:API module and the language prefixes.';
const JSON_API_FIX = 'Check the site address and that the JSON:API module is enabled.';
const REDIRECT_FIX =
  'Configure the final site address (scheme, host and language prefixes) so that no redirect is needed.';

/**
 * Retry-After in ms from now, parsed exactly like the engine ledger
 * (parseRetryAfter): 1–10 decimal digits are seconds, otherwise an HTTP date;
 * anything else (negative, fractional, 11+ digits, junk) is malformed → null.
 * Never shortened or capped: the server's wait is reported as given.
 */
export function retryAfterOf(response: Response): number | null {
  const value = response.headers.get('retry-after');
  if (value === null) return null;
  const text = value.trim();
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (!/[a-z]/i.test(text) || !Number.isFinite(date)) return null;
  return Math.max(0, date - Date.now());
}

/** The failure of a 3xx or a 5xx answer, or null for other statuses. */
function redirectOrServerFailure(status: number, after: number | null, what: string): SourceFailure | null {
  if (status >= 300 && status < 400) {
    const message = `${what}: Drupal answered with a redirect (${status}), which is not followed`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { fix: REDIRECT_FIX });
  }
  if (status >= 500) {
    return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Drupal answered ${status}`, {
      retryable: true,
      retryAfterMs: after,
    });
  }
  return null;
}

/** The error a non-2xx Drupal answer means (404 is the caller's to interpret). */
export function failureOf(response: Response, what: string): SourceFailure {
  const status = response.status;
  const after = retryAfterOf(response);
  if (status === 429 || (status === 503 && after !== null)) {
    return new SourceFailure('SOURCE_RATE_LIMITED', `${what}: Drupal answered ${status} (throttled); retry later`, {
      retryable: true,
      retryAfterMs: after ?? DEFAULT_RETRY_AFTER_MS,
    });
  }
  if (status === 401) {
    const message = `${what}: Drupal refused the credentials (401)`;
    return new SourceFailure('SOURCE_UNAUTHORIZED', message, { fix: CREDENTIALS_FIX });
  }
  if (status === 403) {
    return new SourceFailure('SOURCE_FORBIDDEN', `${what}: Drupal denied access (403)`, { fix: ACCESS_FIX });
  }
  if (status === 404) {
    return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: not found (404)`, { fix: NOT_FOUND_FIX });
  }
  if (status === 406 || status === 415) {
    const message = `${what}: the address does not answer as Drupal JSON:API (${status})`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { fix: JSON_API_FIX });
  }
  const other = redirectOrServerFailure(status, after, what);
  if (other !== null) return other;
  return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: unexpected answer ${status}`, { retryable: false });
}
