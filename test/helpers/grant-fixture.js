// Grants as an application server signs them, and the ways to forge one. The keys are those of the service token
// fixture: made for each run, none is committed.
import { SignJWT, UnsecuredJWT, generateKeyPair, importJWK } from 'jose';

import { ISSUER, KID, PUBLIC_KEY_SET, SITE, current, previous, stranger } from './service-token-fixture.js';

export const GRANT = 'X-Foliwake-Grant';
export const RESULT = 'x-foliwake-grant-result';
export const RIGHT = 'club.read';
export const PUBLIC_KEYS = JSON.parse(PUBLIC_KEY_SET).keys;
export { ISSUER, KID, SITE, current, previous, stranger };

export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const audienceOf = (site) => `reader:live:${site}`;

/** The claims of a grant for `path`; a claim given as undefined is left out. */
export function claimsOf(path, { site = SITE, ...claims } = {}) {
  const iat = nowSeconds();
  return { iss: ISSUER, aud: audienceOf(site), path, right: RIGHT, iat, exp: iat + 60, ...claims };
}

export async function signed(claims, { privateJwk = current.privateJwk, header = {} } = {}) {
  const key = await importJWK(privateJwk, 'ES256');
  return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: KID, typ: 'JWT', ...header }).sign(key);
}

/** A grant for `path`, signed with the current key. `options`: claims to change, and `site`. */
export const grantFor = (path, options) => signed(claimsOf(path, options));

/** A token for the door of a closed path, signed with the same key as the grants. */
export const serviceTokenFor = (path, claims = {}) =>
  signed({ ...claimsOf(path), aud: `site:${SITE}`, right: undefined, ...claims });

/** `grant` with one character of its signature changed. */
export function tampered(grant) {
  const at = grant.length - 10;
  return `${grant.slice(0, at)}${grant[at] === 'A' ? 'B' : 'A'}${grant.slice(at + 1)}`;
}

/** `grant` with other claims under the old signature. */
export function reworded(grant, claims) {
  const [head, , signature] = grant.split('.');
  return [head, Buffer.from(JSON.stringify(claims)).toString('base64url'), signature].join('.');
}

const secretOf = (text) => new TextEncoder().encode(text);

async function rs256(claims) {
  const { privateKey } = await generateKeyPair('RS256');
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: KID }).sign(privateKey);
}

/** Forgeries of the head of a grant, by name: what an attacker without the private key can make. */
export async function forgedHeads(path) {
  const claims = claimsOf(path);
  const hs256 = (secret) => new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: KID }).sign(secretOf(secret));
  const byStranger = (header) => signed(claims, { privateJwk: stranger.privateJwk, header });
  return {
    'alg none': new UnsecuredJWT(claims).encode(),
    'alg none with a signature': (await grantFor(path)).replace(/^[^.]+/, headOf({ alg: 'none', kid: KID })),
    'HS256 with the public key as JSON': await hs256(JSON.stringify(current.publicJwk)),
    'HS256 with the public point': await hs256(`${current.publicJwk.x}${current.publicJwk.y}`),
    RS256: await rs256(claims),
    'a key of its own in `jwk`': await byStranger({ jwk: stranger.publicJwk }),
    'an address of keys in `jku`': await byStranger({ jku: 'https://keys.example.com/jwks.json' }),
    'another key under a listed kid': await byStranger({}),
  };
}

export const headOf = (header) => Buffer.from(JSON.stringify(header)).toString('base64url');
