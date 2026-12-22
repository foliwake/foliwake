// Approved HTTP for the Google connectors (`@foliwake/google-docs/http`): the request wrapper, the JSON readers,
// the throttling report to the engine's rate ledger, and failureFor, which maps a Google error response to a
// SourceFailure with a documented SourceErrorCode. Messages never contain URLs, tokens or provider bodies.
import type { OperationContext } from 'foliwake/plugin-api';

import { readErrorJson } from './json.js';
import { SourceFailure } from './source-failure.js';
import { errorReasons, reportThrottling, retryAfterMs, throttlingOf } from './throttling.js';

export { approvedFetch, checkOperation, requestsUsed } from './approved-fetch.js';
export { isRecord, MAX_ERROR_BODY_BYTES, readErrorJson, readJson } from './json.js';
export { SourceFailure } from './source-failure.js';
export type { SourceFailureOptions } from './source-failure.js';
export {
  errorReasons,
  reportThrottling,
  retryAfterMs,
  scopeOf,
  THROTTLING_REASONS,
  throttlingOf,
} from './throttling.js';

/** The texts failureFor uses for a 404 and a 403 instead of its defaults. */
export interface FailureTexts {
  notFound?: string;
  fix404?: string;
  fix403?: string;
  /** When set, a 403 for a missing scope or an API switched off is SOURCE_SCOPE_MISSING with this fix. */
  fixScope?: string;
}

/** Google's reasons for a token without the needed scope, or a project with the API switched off. */
export const SCOPE_REASONS: readonly string[] = Object.freeze([
  'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
  'insufficientPermissions',
  'SERVICE_DISABLED',
  'accessNotConfigured',
]);

const DAILY_QUOTA_FIX = 'Raise the "Queries per day" quota of the Google Cloud project or sync tomorrow.';
const RATE_LIMIT_FIX = 'Wait and sync again; sync fewer documents at once.';
const UNAUTHORIZED_FIX =
  'Check the credential references of this source; the key or refresh token may be revoked or expired.';
const FORBIDDEN_FIX =
  'Share the folder or document with the service account (Viewer is enough) or the authorizing user, ' +
  'and enable the Google Docs and Drive APIs for the project.';
const NOT_FOUND_FIX = 'Check the ID and share it with the service account or the authorizing user.';

/** The failure for documented throttling, reported to the engine's ledger first. */
function throttlingFailure(
  op: OperationContext,
  response: Response,
  what: string,
  reasons: readonly string[],
  daily: boolean,
): SourceFailure {
  const status = response.status;
  const reasonText = reasonTextOf(reasons);
  const wait = reportThrottling(op, response, reasons);
  if (daily) {
    const message = `${what}: the daily Google API quota is exhausted${reasonText}`;
    return new SourceFailure('SOURCE_RATE_LIMITED', message, {
      retryable: false,
      retryAfterMs: wait,
      fix: DAILY_QUOTA_FIX,
    });
  }
  const message = `${what}: Google rate-limited the request (HTTP ${status})${reasonText}`;
  return new SourceFailure('SOURCE_RATE_LIMITED', message, {
    retryable: true,
    retryAfterMs: wait,
    fix: RATE_LIMIT_FIX,
  });
}

/** ` (reason, …)` for the distinct reasons, or '' when there are none. */
function reasonTextOf(reasons: readonly string[]): string {
  return reasons.length ? ` (${[...new Set(reasons)].join(', ')})` : '';
}

/**
 * A SourceFailure for a non-2xx Google API response; documented throttling
 * is reported to the engine's ledger first. `what` names the resource,
 * `notFound` the text for a 404.
 */
export async function failureFor(
  op: OperationContext,
  response: Response,
  what: string,
  texts: FailureTexts = {},
): Promise<SourceFailure> {
  const status = response.status;
  const reasons = errorReasons(await readErrorJson(response));
  const reasonText = reasonTextOf(reasons);
  if (status >= 300 && status < 400) {
    const message = `${what}: unexpected redirect (HTTP ${status}); credentialed requests are never redirected`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: false });
  }
  const throttled = throttlingOf(status, reasons);
  if (throttled) return throttlingFailure(op, response, what, reasons, throttled.daily);
  if (status === 401) {
    const message = `${what}: Google refused the access token (HTTP 401)${reasonText}`;
    return new SourceFailure('SOURCE_UNAUTHORIZED', message, { retryable: false, fix: UNAUTHORIZED_FIX });
  }
  if (status === 403 && texts.fixScope !== undefined && reasons.some((r) => SCOPE_REASONS.includes(r))) {
    const message = `${what}: the connection may not read this API (HTTP 403)${reasonText}`;
    return new SourceFailure('SOURCE_SCOPE_MISSING', message, { retryable: false, fix: texts.fixScope });
  }
  if (status === 403) {
    const message = `${what}: access denied (HTTP 403)${reasonText}`;
    return new SourceFailure('SOURCE_FORBIDDEN', message, { retryable: false, fix: texts.fix403 ?? FORBIDDEN_FIX });
  }
  if (status === 404) {
    const message = `${what}: ${texts.notFound ?? 'not found, or not shared with this source'} (HTTP 404)`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: false, fix: texts.fix404 ?? NOT_FOUND_FIX });
  }
  if (status >= 500) {
    const message = `${what}: Google is unavailable (HTTP ${status})${reasonText}`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: true, retryAfterMs: retryAfterMs(response) });
  }
  const message = `${what}: unexpected answer (HTTP ${status})${reasonText}`;
  return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: false });
}
