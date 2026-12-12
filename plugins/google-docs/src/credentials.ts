// The credential names of the Google connectors (credentialSchema) and the secret strings of a credential set,
// for output redaction checks (every value plus the key parts inside a service-account JSON key).
import { isRecord } from './json.js';

/** Credential names (credentialSchema). */
export const CREDENTIALS = Object.freeze({
  serviceAccountKey: 'serviceAccountKey',
  oauthClientId: 'oauthClientId',
  oauthClientSecret: 'oauthClientSecret',
  oauthRefreshToken: 'oauthRefreshToken',
});

/** The private key, its key ID and every PEM body line of a parsed service-account JSON key. */
function keyParts(parsed: Record<string, any>, out: string[]): void {
  for (const field of ['private_key', 'private_key_id']) {
    const v = parsed[field];
    if (typeof v === 'string' && v.length >= 8) out.push(v);
  }
  // Every base64 body line of the PEM, so a pasted fragment is caught too; the short final line
  // as well (16+ characters: base64 of 12+ random key bytes, so a false match is negligible).
  if (typeof parsed.private_key === 'string') {
    for (const line of parsed.private_key.split(/\r?\n/)) {
      if (line.length >= 16 && !line.startsWith('-----')) out.push(line);
    }
  }
}

/**
 * Secret strings of a credential set, for output redaction checks: every
 * credential value plus the private key and client secret inside a JSON key.
 */
export function secretValues(credentials: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const value of Object.values(credentials)) {
    if (typeof value === 'string' && value.length >= 8) out.push(value);
  }
  const key = credentials[CREDENTIALS.serviceAccountKey];
  if (typeof key === 'string') {
    try {
      const parsed = JSON.parse(key);
      if (isRecord(parsed)) keyParts(parsed, out);
    } catch {
      // not JSON: the whole value is already listed
    }
  }
  return out;
}
