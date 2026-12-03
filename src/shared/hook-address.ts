// Where an app hook may be sent (contract §8.7.5): `https:` only, and only to public addresses, classified by
// the approved fetch's filter (src/sources/approved-fetch.ts) so the engine has one notion of "public".
// FOLIWAKE_HOOKS_ALLOW_PRIVATE=1 lets the operator send hooks over `http:` and to loopback or private
// addresses (a self-hosted app on `http://app:3000`, local development on localhost). Link-local and cloud
// metadata addresses are refused even then: no hook has a reason to reach them.
// Checked when the site entry is read and again, on the resolved addresses, before each POST; the POST then
// connects only to the addresses that were checked (checkedHookAddresses), never to a second resolution of the name.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type { Env } from '@foliwake/release-formats/brand';
import { isAlwaysBlocked, isPublicAddress } from '../sources/approved-fetch.js';

export const ALLOW_PRIVATE_HOOKS_ENV = 'FOLIWAKE_HOOKS_ALLOW_PRIVATE';

export type AddressLookup = (host: string) => Promise<Array<{ address: string }>>;

/** An address a hook may connect to: every address of its host was checked. */
export interface CheckedAddress {
  address: string;
  family: number;
}

const defaultLookup: AddressLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Whether the operator lets hooks reach private addresses. */
export function hooksAllowPrivate(env: Env = process.env as Env): boolean {
  return env[ALLOW_PRIVATE_HOOKS_ENV] === '1';
}

const LOOPBACK_NAMES = new Set(['localhost', 'localhost.']);

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function parsed(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

type Refused = 'link-local or metadata' | 'private';

/** Why a hook may not reach `address` (an IP literal), or null. */
function refusedKind(address: string, allowPrivate: boolean): Refused | null {
  if (isAlwaysBlocked(address)) return 'link-local or metadata';
  return allowPrivate || isPublicAddress(address) ? null : 'private';
}

const REMEDY: Record<Refused, string> = {
  'link-local or metadata': 'which no hook may reach',
  private: `${ALLOW_PRIVATE_HOOKS_ENV}=1 allows it`,
};

/** Why `text` cannot be a hook URL, or null. Never names anything but the URL's scheme and host. */
export function hookUrlProblem(text: unknown, allowPrivate: boolean): string | null {
  const url = typeof text === 'string' ? parsed(text) : null;
  if (url === null) return 'must be an absolute URL';
  if (url.username || url.password) return 'must not carry a user name or password';
  if (url.protocol === 'http:' && !allowPrivate)
    return `must use https: (http: only with ${ALLOW_PRIVATE_HOOKS_ENV}=1)`;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must use https:';
  const host = hostOf(url);
  if (LOOPBACK_NAMES.has(host) && !allowPrivate)
    return `must not point at localhost (${ALLOW_PRIVATE_HOOKS_ENV}=1 allows it)`;
  const kind = isIP(host) ? refusedKind(host, allowPrivate) : null;
  return kind ? `must not point at the ${kind} address ${host} (${REMEDY[kind]})` : null;
}

async function addressesOf(host: string, lookup: AddressLookup): Promise<CheckedAddress[]> {
  const found = isIP(host) ? [{ address: host }] : await lookup(host);
  return found.map(({ address }) => ({ address, family: isIP(address) }));
}

/**
 * Resolves `url`'s host once and checks every address; throws unless all may be reached. The hook is sent to
 * the returned addresses only, so a name that resolves differently the next time cannot redirect it.
 * The message names the host, never the address: the row's error is read by the site's organisation.
 */
export async function checkedHookAddresses(
  url: URL,
  allowPrivate: boolean,
  lookup: AddressLookup = defaultLookup,
): Promise<CheckedAddress[]> {
  const host = hostOf(url);
  const addresses = await addressesOf(host, lookup);
  if (addresses.length === 0) throw new Error(`the app hook host ${host} does not resolve`);
  for (const { address } of addresses) {
    const kind = refusedKind(address, allowPrivate);
    if (kind) throw new Error(`the app hook host ${host} resolves to a ${kind} address; ${REMEDY[kind]}`);
  }
  return addresses;
}
