// Read-only Google authentication (`@foliwake/google-docs/auth`): a per-session token provider for a
// service-account JSON key or an OAuth refresh token, through the approved fetch to the fixed token endpoint.
// The access token lives only in the session's memory; a grant with any write scope is refused.
import type { OperationContext } from 'foliwake/plugin-api';

import { approvedFetch } from './approved-fetch.js';
import { grantFor, TOKEN_URL } from './grants.js';
import type { AuthMode } from './grants.js';
import { isRecord, readJson } from './json.js';
import { covers, READ_ONLY_SCOPES, readOnlyScopes, SCOPES } from './scopes.js';
import type { SecretRegistry } from './secrets.js';
import { SourceFailure } from './source-failure.js';
import { reportThrottling, retryAfterMs } from './throttling.js';

export { CREDENTIALS, secretValues } from './credentials.js';
export { TOKEN_URL } from './grants.js';
export type { AuthMode } from './grants.js';
export {
  readOnlyScopes,
  SCOPE_DOCUMENTS,
  SCOPE_DRIVE_METADATA,
  SCOPE_DRIVE_READONLY,
  SCOPE_SPREADSHEETS,
  SCOPES,
  SHEETS_SCOPES,
} from './scopes.js';

const MAX_BODY = 64 * 1024;
const EARLY_REFRESH_MS = 60_000;

/**
 * The explicit allow-list of token-endpoint error codes that are reported
 * (RFC 6749 §5.2 codes Google documents, plus Google's documented extras).
 * Any other code, and every `error_description` or other body text, is never
 * reported: an unknown answer becomes a generic error.
 */
export const TOKEN_ERRORS: Readonly<Record<string, { code: string; fix: string }>> = Object.freeze({
  invalid_grant: {
    code: 'SOURCE_UNAUTHORIZED',
    fix:
      'The key, refresh token or server clock is invalid: ' +
      'create a new key or re-authorize, and check the server time.',
  },
  invalid_client: {
    code: 'SOURCE_UNAUTHORIZED',
    fix: 'The OAuth client or service-account key is invalid or deleted.',
  },
  unauthorized_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The client is not authorized for this grant type.' },
  deleted_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The OAuth client was deleted; create a new one.' },
  disabled_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The signing key is disabled; enable it or create a new key.' },
  access_denied: { code: 'SOURCE_FORBIDDEN', fix: 'Access to the read-only scopes was denied.' },
  invalid_scope: {
    code: 'SOURCE_FORBIDDEN',
    fix: 'The read-only scopes were refused; check the OAuth consent configuration.',
  },
  admin_policy_enforced: {
    code: 'SOURCE_FORBIDDEN',
    fix: 'A Google Workspace administrator policy blocks these scopes.',
  },
  org_internal: { code: 'SOURCE_FORBIDDEN', fix: 'The OAuth client is restricted to another organization.' },
});

/** What createTokenProvider returns. */
export interface TokenProvider {
  /** Drops the cached token (after a 401). */
  invalidate(): void;
  /** A cached access token, or a new one. */
  get(op: OperationContext): Promise<string>;
}

/** The failure for a token answer other than 200; nothing from the body but an allow-listed error code. */
function refusal(op: OperationContext, response: Response, json: unknown, refused: string): SourceFailure {
  const status = response.status;
  if (status === 429) {
    const message = 'Google rate-limited the token request (HTTP 429)';
    return new SourceFailure('SOURCE_RATE_LIMITED', message, {
      retryable: true,
      retryAfterMs: reportThrottling(op, response),
    });
  }
  if (status >= 500) {
    const message = `the Google token endpoint is unavailable (HTTP ${status})`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: true, retryAfterMs: retryAfterMs(response) });
  }
  const code =
    isRecord(json) && typeof json.error === 'string' && Object.hasOwn(TOKEN_ERRORS, json.error) ? json.error : null;
  const known = code ? TOKEN_ERRORS[code] : undefined;
  if (!code || !known) {
    // Unknown code or unreadable body: generic, nothing from the body.
    const generic = status === 400 || status === 401 ? 'SOURCE_UNAUTHORIZED' : 'SOURCE_UNAVAILABLE';
    return new SourceFailure(generic, `Google refused the ${refused} (HTTP ${status})`, {
      retryable: false,
      fix: 'Check the credentials of this source.',
    });
  }
  return new SourceFailure(known.code, `Google refused the ${refused} (HTTP ${status}, ${code})`, {
    retryable: false,
    fix: known.fix,
  });
}

/** Whether a token answer is a bearer access token. */
function isBearerToken(json: unknown): json is Record<string, any> & { access_token: string } {
  if (!isRecord(json) || typeof json.access_token !== 'string' || json.access_token === '') return false;
  return json.token_type === undefined || String(json.token_type).toLowerCase() === 'bearer';
}

/**
 * Throws SOURCE_FORBIDDEN when the granted scopes (`json.scope`) include a scope that is not read-only or lack a
 * requested one, or when a refresh-token answer does not state them.
 */
function checkGrantedScopes(json: Record<string, any>, mode: AuthMode, scopes: readonly string[]): void {
  if (typeof json.scope === 'string') {
    const granted = json.scope.split(/\s+/).filter(Boolean);
    const writable = granted.filter((s) => !READ_ONLY_SCOPES.has(s));
    if (writable.length) {
      const message =
        `the credential grants more than read-only access (${writable.length} non-read-only scope(s)); ` +
        'this source accepts read-only grants only';
      throw new SourceFailure('SOURCE_FORBIDDEN', message, { fix: `Authorize only ${scopes.join(' and ')}.` });
    }
    const missing = scopes.filter((scope) => !covers(granted, scope));
    if (missing.length > 0) {
      const failure = new SourceFailure('SOURCE_FORBIDDEN', 'the credential lacks a required read-only scope', {
        fix: `Authorize ${scopes.join(' and ')}.`,
      });
      throw Object.assign(failure, { missingScopes: missing });
    }
  } else if (mode === 'oauth-refresh-token') {
    const message = 'the token response does not state the granted scopes; read-only access cannot be verified';
    throw new SourceFailure('SOURCE_FORBIDDEN', message, { fix: `Authorize only ${scopes.join(' and ')}.` });
  }
}

/** The token request body, at most 64 KiB. */
function requestBody(form: Record<string, string>): string {
  const body = new URLSearchParams(form).toString();
  if (Buffer.byteLength(body) > MAX_BODY) {
    throw new SourceFailure('SOURCE_CONFIG_INVALID', 'the token request would exceed 64 KiB', {
      fix: 'Check the credential values.',
    });
  }
  return body;
}

/**
 * A per-session token provider. `get(op)` returns a cached access token or
 * obtains a new one; `invalidate()` drops it (after a 401). Every signed
 * assertion is recorded in `secrets` before it is sent, every access token
 * right after it is parsed (src/secrets.ts: engine registerSecret adapter).
 *
 * Tokens are requested through the approved fetch (POST ≤ 64 KiB to the fixed token endpoint; POST is never
 * retried and, carrying credentials, never redirected). Two modes:
 * - `service-account`: a JSON key (credential `serviceAccountKey`) signs an
 *   RS256 JWT bearer assertion (RFC 7523) for the two read-only scopes. The
 *   key's own `token_uri` is ignored: tokens are only ever requested from
 *   https://oauth2.googleapis.com/token.
 * - `oauth-refresh-token`: an installed/web OAuth client (credentials
 *   `oauthClientId`, `oauthClientSecret`) exchanges a refresh token
 *   (`oauthRefreshToken`) that a user granted for read-only scopes.
 * The access token lives only in the session's memory. It is never logged,
 * returned, put into a diagnostic, URL, cursor or handle. A granted scope set
 * that includes any write scope is refused (read-only by construction).
 *
 * @param requestedScopes the read-only scopes to request (default: this plugin's SCOPES;
 *   google-drive-markdown requests drive.readonly). Only read-only scopes are accepted (readOnlyScopes:
 *   checked and frozen-copied here, before any request). A grant must cover every one of them. A
 *   service-account token response without a `scope` field is accepted because the signed
 *   assertion itself names only these checked read-only scopes; a refresh-token response must state them.
 */
export function createTokenProvider(
  mode: AuthMode,
  credentials: Readonly<Record<string, string>>,
  secrets: SecretRegistry,
  requestedScopes: readonly string[] = SCOPES,
): TokenProvider {
  const scopes = readOnlyScopes(requestedScopes);
  let cached: { token: string; expiresAt: number } | null = null;
  const refused = mode === 'service-account' ? 'service-account assertion' : 'refresh token';
  return {
    invalidate() {
      cached = null;
    },
    async get(op: OperationContext): Promise<string> {
      if (cached && cached.expiresAt - EARLY_REFRESH_MS > Date.now()) return cached.token;
      cached = null;
      secrets.assertSupported(); // before any token is obtained or used
      const grant = grantFor(mode, credentials, scopes);
      if (!grant.ok) throw grant.failure;
      const form = grant.form();
      if (form.assertion !== undefined) secrets.add(form.assertion); // registered BEFORE the POST
      const body = requestBody(form);
      const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      const init = { method: 'POST' as const, headers, body, metric: 'google-token' };
      const response = await approvedFetch(op, TOKEN_URL, init, 'Google token request');
      const json = await readJson(response);
      if (response.status !== 200) throw refusal(op, response, json, refused);
      if (!isBearerToken(json)) {
        throw new SourceFailure('SOURCE_UNAVAILABLE', 'the Google token endpoint returned no bearer access token', {
          retryable: true,
        });
      }
      secrets.add(json.access_token); // registered right after parsing, before any use
      checkGrantedScopes(json, mode, scopes);
      const lifetime = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in * 1000 : 300_000;
      cached = { token: json.access_token, expiresAt: Date.now() + lifetime };
      return cached.token;
    },
  };
}
