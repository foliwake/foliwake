// Read-only Google authentication through the approved fetch (POST ≤ 64 KiB to
// the fixed token endpoint; POST is never retried and, carrying credentials,
// never redirected). Two modes:
//
// - `service-account`: a JSON key (credential `serviceAccountKey`) signs an
//   RS256 JWT bearer assertion (RFC 7523) for the two read-only scopes. The
//   key's own `token_uri` is ignored: tokens are only ever requested from
//   https://oauth2.googleapis.com/token.
// - `oauth-refresh-token`: an installed/web OAuth client (credentials
//   `oauthClientId`, `oauthClientSecret`) exchanges a refresh token
//   (`oauthRefreshToken`) that a user granted for read-only scopes.
//
// The access token lives only in the session's memory. It is never logged,
// returned, put into a diagnostic, URL, cursor or handle. A granted scope set
// that includes any write scope is refused (read-only by construction).
import { createPrivateKey, sign } from 'node:crypto';

import { SourceFailure, approvedFetch, isRecord, readJson, reportThrottling, retryAfterMs } from './http.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SCOPE_DOCUMENTS = 'https://www.googleapis.com/auth/documents.readonly';
export const SCOPE_DRIVE_METADATA = 'https://www.googleapis.com/auth/drive.metadata.readonly';
/** Read-only access to Drive file contents (files.get?alt=media); also covers the two scopes above. */
export const SCOPE_DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
/** The scopes this plugin requests: read-only, the narrowest that cover documents.get, files.get and files.list. */
export const SCOPES = Object.freeze([SCOPE_DOCUMENTS, SCOPE_DRIVE_METADATA]);
/** Read-only scopes a refresh-token grant may carry (any other granted scope is refused). */
const READ_ONLY_SCOPES = new Set([SCOPE_DOCUMENTS, SCOPE_DRIVE_METADATA, SCOPE_DRIVE_READONLY]);

/**
 * Whether the granted scopes cover the requested `scope` (drive.readonly covers every read-only
 * scope). A requested scope that is not one of the read-only scopes is never covered.
 * @param {string[]} granted @param {string} scope
 */
const covers = (granted, scope) => READ_ONLY_SCOPES.has(scope) && (granted.includes(scope) || granted.includes(SCOPE_DRIVE_READONLY));

/**
 * The requested scopes, checked and copied: a non-empty list of distinct read-only scopes
 * (READ_ONLY_SCOPES). A frozen copy, so a caller cannot change it after the provider exists.
 * Throws a TypeError for anything else (a programming error, never a source condition).
 * @param {unknown} scopes
 * @returns {readonly string[]}
 */
export function readOnlyScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) throw new TypeError('createTokenProvider: scopes must be a non-empty array of read-only Google scopes');
  const copy = [...scopes];
  for (const scope of copy) if (typeof scope !== 'string' || !READ_ONLY_SCOPES.has(scope)) throw new TypeError(`createTokenProvider: ${JSON.stringify(scope)} is not a supported read-only scope (${[...READ_ONLY_SCOPES].join(', ')})`);
  if (new Set(copy).size !== copy.length) throw new TypeError('createTokenProvider: scopes must not repeat');
  return Object.freeze(copy);
}
const MAX_BODY = 64 * 1024;
const EARLY_REFRESH_MS = 60_000;

/** Credential names (credentialSchema). */
export const CREDENTIALS = Object.freeze({
  serviceAccountKey: 'serviceAccountKey',
  oauthClientId: 'oauthClientId',
  oauthClientSecret: 'oauthClientSecret',
  oauthRefreshToken: 'oauthRefreshToken',
});

const b64url = (/** @type {Buffer | string} */ data) => Buffer.from(data).toString('base64url');

/**
 * Secret strings of a credential set, for output redaction checks: every
 * credential value plus the private key and client secret inside a JSON key.
 * @param {Readonly<Record<string, string>>} credentials
 * @returns {string[]}
 */
export function secretValues(credentials) {
  /** @type {string[]} */
  const out = [];
  for (const value of Object.values(credentials)) {
    if (typeof value === 'string' && value.length >= 8) out.push(value);
  }
  const key = credentials[CREDENTIALS.serviceAccountKey];
  if (typeof key === 'string') {
    try {
      const parsed = JSON.parse(key);
      if (isRecord(parsed)) {
        for (const field of ['private_key', 'private_key_id']) {
          const v = parsed[field];
          if (typeof v === 'string' && v.length >= 8) out.push(v);
        }
        // Every base64 body line of the PEM, so a pasted fragment is caught too; the short final line
        // as well (16+ characters: base64 of 12+ random key bytes, so a false match is negligible).
        if (typeof parsed.private_key === 'string') {
          for (const line of parsed.private_key.split(/\r?\n/)) if (line.length >= 16 && !line.startsWith('-----')) out.push(line);
        }
      }
    } catch {
      // not JSON: the whole value is already listed
    }
  }
  return out;
}

/**
 * @param {'service-account' | 'oauth-refresh-token'} mode
 * @param {Readonly<Record<string, string>>} credentials
 * @param {readonly string[]} scopes
 * @returns {{ ok: true, form: () => Record<string, string> } | { ok: false, failure: SourceFailure }}
 */
function grantFor(mode, credentials, scopes) {
  const missing = (/** @type {string[]} */ names) => ({
    ok: /** @type {const} */ (false),
    failure: new SourceFailure('SOURCE_CONFIG_INVALID', `authentication mode "${mode}" needs the credential reference(s) ${names.join(', ')}`, {
      fix: `Set ${names.map((n) => `credentials.${n}`).join(', ')} of this source to environment variable names that hold the values.`,
    }),
  });
  if (mode === 'service-account') {
    const raw = credentials[CREDENTIALS.serviceAccountKey];
    if (typeof raw !== 'string' || raw.trim() === '') return missing([CREDENTIALS.serviceAccountKey]);
    let key;
    try {
      key = JSON.parse(raw);
    } catch {
      key = null;
    }
    if (!isRecord(key) || typeof key.client_email !== 'string' || typeof key.private_key !== 'string' || (key.type !== undefined && key.type !== 'service_account')) {
      return {
        ok: false,
        failure: new SourceFailure('SOURCE_CONFIG_INVALID', 'the service-account credential is not a Google service-account JSON key (client_email and private_key are required)', {
          fix: 'Put the whole JSON key file content of the service account into the referenced environment variable.',
        }),
      };
    }
    let privateKey;
    try {
      privateKey = createPrivateKey(key.private_key);
    } catch {
      return { ok: false, failure: new SourceFailure('SOURCE_CONFIG_INVALID', 'the service-account private key cannot be read', { fix: 'Create a new JSON key for the service account.' }) };
    }
    const email = key.client_email;
    const kid = typeof key.private_key_id === 'string' ? key.private_key_id : undefined;
    return {
      ok: true,
      form() {
        const now = Math.floor(Date.now() / 1000);
        const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(kid ? { kid } : {}) }));
        const claims = b64url(JSON.stringify({ iss: email, scope: scopes.join(' '), aud: TOKEN_URL, iat: now, exp: now + 3600 }));
        const signature = sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey);
        return { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${b64url(signature)}` };
      },
    };
  }
  const names = [CREDENTIALS.oauthClientId, CREDENTIALS.oauthClientSecret, CREDENTIALS.oauthRefreshToken];
  const absent = names.filter((n) => typeof credentials[n] !== 'string' || credentials[n]?.trim() === '');
  // The client secret is optional for some client types; id and refresh token are not.
  const required = absent.filter((n) => n !== CREDENTIALS.oauthClientSecret);
  if (required.length) return missing(required);
  return {
    ok: true,
    form() {
      /** @type {Record<string, string>} */
      const form = { grant_type: 'refresh_token', client_id: String(credentials[CREDENTIALS.oauthClientId]), refresh_token: String(credentials[CREDENTIALS.oauthRefreshToken]) };
      const secret = credentials[CREDENTIALS.oauthClientSecret];
      if (typeof secret === 'string' && secret !== '') form.client_secret = secret;
      return form;
    },
  };
}

/**
 * The explicit allow-list of token-endpoint error codes that are reported
 * (RFC 6749 §5.2 codes Google documents, plus Google's documented extras).
 * Any other code, and every `error_description` or other body text, is never
 * reported: an unknown answer becomes a generic error.
 */
export const TOKEN_ERRORS = Object.freeze(/** @type {Record<string, { code: string, fix: string }>} */ ({
  invalid_grant: { code: 'SOURCE_UNAUTHORIZED', fix: 'The key, refresh token or server clock is invalid: create a new key or re-authorize, and check the server time.' },
  invalid_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The OAuth client or service-account key is invalid or deleted.' },
  unauthorized_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The client is not authorized for this grant type.' },
  deleted_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The OAuth client was deleted; create a new one.' },
  disabled_client: { code: 'SOURCE_UNAUTHORIZED', fix: 'The signing key is disabled; enable it or create a new key.' },
  access_denied: { code: 'SOURCE_FORBIDDEN', fix: 'Access to the read-only scopes was denied.' },
  invalid_scope: { code: 'SOURCE_FORBIDDEN', fix: 'The read-only scopes were refused; check the OAuth consent configuration.' },
  admin_policy_enforced: { code: 'SOURCE_FORBIDDEN', fix: 'A Google Workspace administrator policy blocks these scopes.' },
  org_internal: { code: 'SOURCE_FORBIDDEN', fix: 'The OAuth client is restricted to another organization.' },
}));

/**
 * A per-session token provider. `get(op)` returns a cached access token or
 * obtains a new one; `invalidate()` drops it (after a 401). Every signed
 * assertion is recorded in `secrets` before it is sent, every access token
 * right after it is parsed (src/secrets.js: engine registerSecret adapter).
 * @param {'service-account' | 'oauth-refresh-token'} mode
 * @param {Readonly<Record<string, string>>} credentials
 * @param {ReturnType<typeof import('./secrets.js').createSecretRegistry>} secrets
 * @param {readonly string[]} [requestedScopes] the read-only scopes to request (default: this plugin's SCOPES;
 *   google-drive-markdown requests drive.readonly). Only read-only scopes are accepted (readOnlyScopes:
 *   checked and frozen-copied here, before any request). A grant must cover every one of them. A
 *   service-account token response without a `scope` field is accepted because the signed
 *   assertion itself names only these checked read-only scopes; a refresh-token response must state them.
 */
export function createTokenProvider(mode, credentials, secrets, requestedScopes = SCOPES) {
  const scopes = readOnlyScopes(requestedScopes);
  /** @type {{ token: string, expiresAt: number } | null} */
  let cached = null;
  const refused = mode === 'service-account' ? 'service-account assertion' : 'refresh token';
  return {
    invalidate() {
      cached = null;
    },
    /** @param {OperationContext} op @returns {Promise<string>} */
    async get(op) {
      if (cached && cached.expiresAt - EARLY_REFRESH_MS > Date.now()) return cached.token;
      cached = null;
      secrets.assertSupported(); // before any token is obtained or used
      const grant = grantFor(mode, credentials, scopes);
      if (!grant.ok) throw grant.failure;
      const form = grant.form();
      if (form.assertion !== undefined) secrets.add(form.assertion); // registered BEFORE the POST
      const body = new URLSearchParams(form).toString();
      if (Buffer.byteLength(body) > MAX_BODY) throw new SourceFailure('SOURCE_CONFIG_INVALID', 'the token request would exceed 64 KiB', { fix: 'Check the credential values.' });
      const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      const response = await approvedFetch(op, TOKEN_URL, { method: 'POST', headers, body, metric: 'google-token' }, 'Google token request');
      const json = await readJson(response);
      if (response.status !== 200) {
        if (response.status === 429) throw new SourceFailure('SOURCE_RATE_LIMITED', 'Google rate-limited the token request (HTTP 429)', { retryable: true, retryAfterMs: reportThrottling(op, response) });
        if (response.status >= 500) throw new SourceFailure('SOURCE_UNAVAILABLE', `the Google token endpoint is unavailable (HTTP ${response.status})`, { retryable: true, retryAfterMs: retryAfterMs(response) });
        const code = isRecord(json) && typeof json.error === 'string' && Object.hasOwn(TOKEN_ERRORS, json.error) ? json.error : null;
        const known = code ? TOKEN_ERRORS[code] : undefined;
        if (!code || !known) {
          // Unknown code or unreadable body: generic, nothing from the body.
          throw new SourceFailure(response.status === 400 || response.status === 401 ? 'SOURCE_UNAUTHORIZED' : 'SOURCE_UNAVAILABLE', `Google refused the ${refused} (HTTP ${response.status})`, { retryable: false, fix: 'Check the credentials of this source.' });
        }
        throw new SourceFailure(known.code, `Google refused the ${refused} (HTTP ${response.status}, ${code})`, { retryable: false, fix: known.fix });
      }
      if (!isRecord(json) || typeof json.access_token !== 'string' || json.access_token === '' || (json.token_type !== undefined && String(json.token_type).toLowerCase() !== 'bearer')) {
        throw new SourceFailure('SOURCE_UNAVAILABLE', 'the Google token endpoint returned no bearer access token', { retryable: true });
      }
      secrets.add(json.access_token); // registered right after parsing, before any use
      if (typeof json.scope === 'string') {
        const granted = json.scope.split(/\s+/).filter(Boolean);
        const writable = granted.filter((s) => !READ_ONLY_SCOPES.has(s));
        if (writable.length) {
          throw new SourceFailure('SOURCE_FORBIDDEN', `the credential grants more than read-only access (${writable.length} non-read-only scope(s)); this source accepts read-only grants only`, {
            fix: `Authorize only ${scopes.join(' and ')}.`,
          });
        }
        if (!scopes.every((scope) => covers(granted, scope))) throw new SourceFailure('SOURCE_FORBIDDEN', 'the credential lacks a required read-only scope', { fix: `Authorize ${scopes.join(' and ')}.` });
      } else if (mode === 'oauth-refresh-token') {
        throw new SourceFailure('SOURCE_FORBIDDEN', 'the token response does not state the granted scopes; read-only access cannot be verified', { fix: `Authorize only ${scopes.join(' and ')}.` });
      }
      const lifetime = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in * 1000 : 300_000;
      cached = { token: json.access_token, expiresAt: Date.now() + lifetime };
      return cached.token;
    },
  };
}
