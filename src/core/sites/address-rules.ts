// Which public addresses an organisation admin may give its site. Every site of a server is
// reached through the same listeners: a host the site lists is a host it is served on, so a
// host DNS already points at the server (another organisation's domain, the managed name of a
// site not created yet) would be claimed by listing it. An organisation admin therefore keeps the
// address fields as they are, removes them (the site then takes its managed addresses), or sets
// them within the site's own managed names (src/sites/addresses.ts):
//   live hosts      <site>--<org>.<liveDomain>, <site>.<liveDomain>
//   preview host    <site>.<previewDomain>
//   branch hosts    under <previewDomain>, or none (null)
// and `liveUrl` / `previewUrl` on those hosts. Any other host is the installation's to set.
// Without installation `addresses` a site has no managed names, so the fields are the installation's.
import { isDeepStrictEqual } from 'node:util';

import { type AddressDefaults, resolveSiteAddresses } from '../../sites/addresses.js';
import type { JsonObject } from '../../sites/store/types.js';
import { refusal } from '../errors.js';

export const ADDRESS_FIELDS = [
  'liveHosts',
  'liveAliases',
  'liveUrl',
  'previewBaseHost',
  'previewUrl',
  'branchHostDomain',
] as const;

type AddressField = (typeof ADDRESS_FIELDS)[number];

interface ManagedNames {
  live: readonly string[];
  preview: string;
  branchDomain: string;
}

/** The site's managed names on this server; null without installation `addresses`. */
function managedNamesOf(entry: JsonObject, defaults: AddressDefaults | null): ManagedNames | null {
  if (defaults === null) return null;
  const site = {
    id: String(entry.id),
    branchHostDomain: null,
    ...(typeof entry.org === 'string' ? { org: entry.org } : {}),
  };
  const resolved = resolveSiteAddresses(site, defaults);
  if (!resolved.ok) return null;
  const { liveHosts, previewBaseHost } = resolved.addresses;
  return { live: liveHosts, preview: previewBaseHost, branchDomain: defaults.previewDomain };
}

function hostOfUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

const hostsWithin = (value: unknown, hosts: readonly string[]): boolean =>
  Array.isArray(value) && value.every((host) => typeof host === 'string' && hosts.includes(host));

function withinManaged(field: AddressField, value: unknown, names: ManagedNames): boolean {
  switch (field) {
    case 'liveHosts':
    case 'liveAliases':
      return hostsWithin(value, names.live);
    case 'liveUrl':
      return names.live.includes(hostOfUrl(value) ?? '');
    case 'previewBaseHost':
      return value === names.preview;
    case 'previewUrl':
      return hostOfUrl(value) === names.preview;
    case 'branchHostDomain':
      return value === null || value === names.branchDomain;
  }
}

function claimRefused(field: AddressField, names: ManagedNames | null) {
  const hosts = names ? [...names.live, names.preview].join(', ') : '';
  const allowed = names
    ? `this site's own managed names (${hosts}, branch hosts under ${names.branchDomain})`
    : 'any managed name: this server manages no addresses';
  const message =
    `"${field}" names a host outside ${allowed}; the installation sets other hosts. ` +
    `Remove "${field}" to use the managed address, or ask the installation for a custom domain.`;
  return refusal('FIELD_SERVER_OWNED', 'forbidden', message);
}

/** An organisation admin's address fields: unchanged, removed, or within the site's managed names. */
export function refuseAddressClaims(
  current: JsonObject,
  requested: JsonObject,
  defaults: AddressDefaults | null,
): void {
  const names = managedNamesOf({ ...requested, org: current.org }, defaults);
  for (const field of ADDRESS_FIELDS) {
    if (!(field in requested) || isDeepStrictEqual(requested[field], current[field])) continue;
    if (names !== null && withinManaged(field, requested[field], names)) continue;
    throw claimRefused(field, names);
  }
}
