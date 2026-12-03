// Verifies the short-lived JWT an application server sends for a closed path (ES256). The token
// proves which server is asking and for which path of which site, never who the end user is: the
// application checks its users before it signs. Delivery holds only public keys, so it cannot mint
// tokens. A token stays replayable until it expires, which is why it names one path and lives briefly.
import { type JWK, createLocalJWKSet, jwtVerify } from 'jose';

export interface ServiceTokenClaim {
  site: string;
  path: string;
}

export interface ServiceTokenOptions {
  /** The expected `iss`. */
  issuer: string;
  /** Public keys with `kid`; two during a rotation. */
  keys: JWK[];
  /** Longest accepted `exp - iat`. */
  maxLifetimeSeconds?: number;
  clockToleranceSeconds?: number;
}

export type ServiceTokenVerifier = (token: string, claim: ServiceTokenClaim) => Promise<boolean>;

/** The most public keys one configuration may hold: a rotation needs two, a slow one three. */
export const MAX_SERVICE_TOKEN_KEYS = 10;

const KID = /^[A-Za-z0-9._-]{1,128}$/;
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const KEY_SET_HINT = 'give the public key set {"keys": [...]} as JSON text.';

/** The keys a configuration value lists: a JWK Set's `keys`, or one JWK on its own. */
function listedKeys(text: unknown, where: string): unknown[] {
  if (typeof text !== 'string' || text.trim() === '') throw new TypeError(`${where} is not set: ${KEY_SET_HINT}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError(`${where} is not valid JSON: ${KEY_SET_HINT}`);
  }
  if (!isObject(parsed)) throw new TypeError(`${where} must be a JSON object: a key set {"keys": [...]} or one JWK.`);
  const list = Object.hasOwn(parsed, 'keys') ? parsed.keys : [parsed];
  const countOk = Array.isArray(list) && list.length > 0 && list.length <= MAX_SERVICE_TOKEN_KEYS;
  if (!countOk) throw new TypeError(`${where}: "keys" must list 1–${MAX_SERVICE_TOKEN_KEYS} public keys.`);
  return list;
}

const isPrivateKey = (key: Record<string, unknown>): boolean =>
  PRIVATE_MEMBERS.some((member) => Object.hasOwn(key, member));

const isEs256PublicKey = (key: Record<string, unknown>): boolean =>
  key.kty === 'EC' && key.crv === 'P-256' && typeof key.x === 'string' && typeof key.y === 'string';

/** Refuses a key that is not a usable ES256 public key with a valid `kid`. `at` names the key in messages. */
function checkPublicKey(key: unknown, at: string): asserts key is Record<string, unknown> & { kid: string } {
  if (!isObject(key)) throw new TypeError(`${at} must be a JWK object.`);
  if (isPrivateKey(key)) {
    const advice = 'Delivery holds public keys only: remove it here and rotate it, since it has left the signer.';
    throw new TypeError(`${at} is a private key. ${advice}`);
  }
  if (!isEs256PublicKey(key)) {
    throw new TypeError(`${at} must be an ES256 public key (kty "EC", crv "P-256", x and y).`);
  }
  if (key.alg !== undefined && key.alg !== 'ES256') throw new TypeError(`${at}: "alg" must be "ES256" when given.`);
  if (key.use !== undefined && key.use !== 'sig') throw new TypeError(`${at}: "use" must be "sig" when given.`);
  if (typeof key.kid !== 'string' || !KID.test(key.kid)) {
    throw new TypeError(`${at} needs a "kid" of [A-Za-z0-9._-], at most 128 characters.`);
  }
}

/**
 * The public keys of a configuration value (`TOKEN_PUBLIC_JWK`): a JWK Set `{"keys": [...]}`, so that a
 * rotation can run with two `kid`s, or, as before, one JWK. Each key is an ES256 public key (EC P-256)
 * with its own `kid`. A private key is refused, so that delivery never holds one. Messages name the
 * problem, never the value.
 *
 * @param where - The setting's name, for messages.
 */
export function parseServiceTokenKeys(text: unknown, where = 'TOKEN_PUBLIC_JWK'): JWK[] {
  const list = listedKeys(text, where);
  const kids = new Set<string>();
  return list.map((key, i) => {
    const at = `${where} key ${i + 1}`;
    checkPublicKey(key, at);
    if (kids.has(key.kid)) throw new TypeError(`${at}: kid "${key.kid}" is listed twice.`);
    kids.add(key.kid);
    return { ...key } as JWK;
  });
}

export function createServiceTokenVerifier({
  issuer,
  keys,
  maxLifetimeSeconds = 120,
  clockToleranceSeconds = 5,
}: ServiceTokenOptions): ServiceTokenVerifier {
  if (keys.length === 0 || keys.some((key) => !key.kid)) {
    throw new TypeError('Service token keys must be a non-empty list, each with a kid');
  }
  const keySet = createLocalJWKSet({ keys });
  return async (token, { site, path }) => {
    try {
      const { payload } = await jwtVerify(token, keySet, {
        algorithms: ['ES256'],
        issuer,
        audience: `site:${site}`,
        clockTolerance: clockToleranceSeconds,
        requiredClaims: ['iat', 'exp', 'path'],
      });
      const { iat, exp } = payload;
      if (typeof iat !== 'number' || typeof exp !== 'number') return false;
      const now = Date.now() / 1000;
      if (exp - iat > maxLifetimeSeconds || iat > now + clockToleranceSeconds) return false;
      return payload.path === path;
    } catch {
      return false;
    }
  };
}
