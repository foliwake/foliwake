// The token request form of each authentication mode: a signed RS256 JWT bearer assertion (RFC 7523) from a
// service-account JSON key, or a refresh-token grant of an OAuth client. A missing or unreadable credential is
// a SOURCE_CONFIG_INVALID failure; nothing is requested here.
import { createPrivateKey, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import { CREDENTIALS } from './credentials.js';
import { isRecord } from './json.js';
import { SourceFailure } from './source-failure.js';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export type AuthMode = 'service-account' | 'oauth-refresh-token';

/** A usable grant (its token request form), or the failure that prevents one. */
export type Grant = { ok: true; form: () => Record<string, string> } | { ok: false; failure: SourceFailure };

const NOT_A_KEY_MESSAGE =
  'the service-account credential is not a Google service-account JSON key ' +
  '(client_email and private_key are required)';
const NOT_A_KEY_FIX =
  'Put the whole JSON key file content of the service account into the referenced environment variable.';

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** The failure for credential references that are not set. */
function missing(mode: AuthMode, names: string[]): Grant {
  const message = `authentication mode "${mode}" needs the credential reference(s) ${names.join(', ')}`;
  const fix =
    `Set ${names.map((n) => `credentials.${n}`).join(', ')} of this source ` +
    'to environment variable names that hold the values.';
  return { ok: false as const, failure: new SourceFailure('SOURCE_CONFIG_INVALID', message, { fix }) };
}

/** A parsed JSON key, or null when the text is not JSON. */
function parsedKey(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Whether a parsed JSON key is a service-account key (client_email and private_key; type, when set). */
function isServiceAccountKey(key: unknown): key is Record<string, any> {
  if (!isRecord(key)) return false;
  if (typeof key.client_email !== 'string' || typeof key.private_key !== 'string') return false;
  return key.type === undefined || key.type === 'service_account';
}

/** The form that signs a JWT bearer assertion for `scopes` with the key, at the time it is called. */
function assertionForm(email: string, kid: string | undefined, privateKey: KeyObject, scopes: readonly string[]) {
  return (): Record<string, string> => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(kid ? { kid } : {}) }));
    const claims = b64url(
      JSON.stringify({ iss: email, scope: scopes.join(' '), aud: TOKEN_URL, iat: now, exp: now + 3600 }),
    );
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey);
    return {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${b64url(signature)}`,
    };
  };
}

/** The grant of a service-account JSON key. */
function serviceAccountGrant(credentials: Readonly<Record<string, string>>, scopes: readonly string[]): Grant {
  const raw = credentials[CREDENTIALS.serviceAccountKey];
  if (typeof raw !== 'string' || raw.trim() === '') return missing('service-account', [CREDENTIALS.serviceAccountKey]);
  const key = parsedKey(raw);
  if (!isServiceAccountKey(key)) {
    return {
      ok: false,
      failure: new SourceFailure('SOURCE_CONFIG_INVALID', NOT_A_KEY_MESSAGE, { fix: NOT_A_KEY_FIX }),
    };
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(key.private_key);
  } catch {
    const failure = new SourceFailure('SOURCE_CONFIG_INVALID', 'the service-account private key cannot be read', {
      fix: 'Create a new JSON key for the service account.',
    });
    return { ok: false, failure };
  }
  const email = key.client_email;
  const kid = typeof key.private_key_id === 'string' ? key.private_key_id : undefined;
  return { ok: true, form: assertionForm(email, kid, privateKey, scopes) };
}

/** The grant of an OAuth client's refresh token. */
function refreshTokenGrant(mode: AuthMode, credentials: Readonly<Record<string, string>>): Grant {
  const names = [CREDENTIALS.oauthClientId, CREDENTIALS.oauthClientSecret, CREDENTIALS.oauthRefreshToken];
  const absent = names.filter((n) => typeof credentials[n] !== 'string' || credentials[n]?.trim() === '');
  // The client secret is optional for some client types; id and refresh token are not.
  const required = absent.filter((n) => n !== CREDENTIALS.oauthClientSecret);
  if (required.length) return missing(mode, required);
  return {
    ok: true,
    form() {
      const form: Record<string, string> = {
        grant_type: 'refresh_token',
        client_id: String(credentials[CREDENTIALS.oauthClientId]),
        refresh_token: String(credentials[CREDENTIALS.oauthRefreshToken]),
      };
      const secret = credentials[CREDENTIALS.oauthClientSecret];
      if (typeof secret === 'string' && secret !== '') form.client_secret = secret;
      return form;
    },
  };
}

/** The grant of `mode` for the credentials and scopes. */
export function grantFor(mode: AuthMode, credentials: Readonly<Record<string, string>>, scopes: readonly string[]) {
  if (mode === 'service-account') return serviceAccountGrant(credentials, scopes);
  return refreshTokenGrant(mode, credentials);
}
