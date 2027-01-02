// FOLIWAKE_READER_KEYS: the public keys of the application servers that may ask for the full version of a page with a
// signed grant, by site.
//
//   {"club":{"issuer":"club-app","keys":[{"kty":"EC","crv":"P-256","x":"…","y":"…","kid":"club-app-2027-01"}]}}
//
// A server whose setting cannot be used does not start: its apps would get errors, and nobody would know why. Messages
// name the site and the problem, never the value: somebody may have put a private key there.
import { type JsonWebKey, createPublicKey } from 'node:crypto';

import { type ReaderGrantVerifier, createReaderGrantVerifier } from '@foliwake/origin/server';
import { parseServiceTokenKeys } from '@foliwake/origin/service-token';

import { SettingsError } from './settings.js';

const SETTING = 'FOLIWAKE_READER_KEYS';
const EXPECTED = 'it must be {"<site id>":{"issuer":"…","keys":[…]}}';

export interface ReaderKeys {
  /** The sites that have keys. */
  siteIds: readonly string[];
  /** Checks the grants of a site, the same one until the server restarts; null: the site has no keys. */
  grantsOf(siteId: string): ReaderGrantVerifier | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parsed(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SettingsError(`${SETTING} is not valid JSON: ${EXPECTED}.`);
  }
  if (isObject(value)) return value;
  throw new SettingsError(`${SETTING} cannot be used: ${EXPECTED}.`);
}

/** The listed keys, each a point of the curve: a mistyped one would otherwise only refuse every grant. */
function publicKeysOf(keys: unknown, where: string) {
  const listed = parseServiceTokenKeys(JSON.stringify({ keys: keys ?? [] }), where);
  for (const [n, key] of listed.entries()) {
    try {
      createPublicKey({ key: key as JsonWebKey, format: 'jwk' });
    } catch {
      throw new TypeError(`${where} key ${n + 1}: x and y are not a point of P-256.`);
    }
  }
  return listed;
}

function verifierOf(siteId: string, entry: unknown): ReaderGrantVerifier {
  const where = `${SETTING}, site ${JSON.stringify(siteId)}`;
  if (!isObject(entry)) throw new SettingsError(`${where} must be {"issuer":"…","keys":[…]}.`);
  const { issuer, keys, ...others } = entry;
  // Somebody may expect more of the setting than it does, such as keys for one right only.
  if (Object.keys(others).length > 0) throw new SettingsError(`${where} has more than "issuer" and "keys".`);
  if (typeof issuer !== 'string' || issuer.trim() === '') {
    throw new SettingsError(`${where} needs an "issuer", the \`iss\` of its grants.`);
  }
  try {
    return createReaderGrantVerifier({ issuer, keys: publicKeysOf(keys, where) });
  } catch (error) {
    throw new SettingsError(error instanceof Error ? error.message : String(error));
  }
}

/** `text`: the value of the setting; null: no site has keys. */
export function readReaderKeys(text: string | null): ReaderKeys {
  const entries = text === null ? [] : Object.entries(parsed(text));
  const verifiers = new Map(entries.map(([siteId, entry]) => [siteId, verifierOf(siteId, entry)]));
  return { siteIds: [...verifiers.keys()], grantsOf: (siteId) => verifiers.get(siteId) ?? null };
}

/** One line for each site in the setting that this server does not have. It may be added later. */
export function warnUnknownSites(
  { siteIds }: ReaderKeys,
  known: ReadonlyMap<string, unknown>,
  log: (line: string) => void,
) {
  for (const siteId of siteIds) {
    if (!known.has(siteId)) log(`Sites: ${SETTING} has keys for ${JSON.stringify(siteId)}, which is no site here.`);
  }
}
