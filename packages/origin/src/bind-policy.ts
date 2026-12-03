// Where a listener may bind. Live listens on loopback only (a CDN is a separate layer). Preview may
// bind elsewhere only with HTTPS and a strong token.
import { envName } from '@foliwake/release-formats/brand';
import type { Channel } from '@foliwake/versioned-repository/foliwake-records';
import type { OriginSite, TlsOptions } from './options.js';

export const DEFAULT_ORIGIN_HOST = '127.0.0.1';
export const MIN_PREVIEW_TOKEN_LENGTH = 32;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** What the bind rules look at (assertBindAllowed). */
export interface BindCheck {
  channel?: Channel;
  host?: string;
  tls?: TlsOptions | null;
  authToken?: string | null;
}

interface SitesBindCheck {
  channel?: Channel;
  host?: string;
  tls?: TlsOptions | null;
  sites?: readonly OriginSite[];
}

function assertNetworkBindIsTlsPreview(channel: Channel, host: string, tls: TlsOptions | null): void {
  if (channel !== 'preview') {
    throw new Error(`The ${channel} origin binds to loopback only; ${host} is not allowed.`);
  }
  if (!tls) throw new Error(`Preview on ${host} requires HTTPS (--tls-cert and --tls-key).`);
}

export function assertBindAllowed({
  channel = 'live',
  host = DEFAULT_ORIGIN_HOST,
  tls = null,
  authToken = null,
}: BindCheck): void {
  if (LOOPBACK_HOSTS.has(host)) return;
  assertNetworkBindIsTlsPreview(channel, host, tls);
  if (!authToken || authToken.length < MIN_PREVIEW_TOKEN_LENGTH) {
    const tokenVariable = envName('PREVIEW_TOKEN');
    throw new Error(`Preview on ${host} requires ${tokenVariable} with at least ${MIN_PREVIEW_TOKEN_LENGTH} characters.`);
  }
}

// The same rules for every site on the listener: network preview needs a strong token for each of them.
export function assertSitesBindAllowed({
  channel = 'live',
  host = DEFAULT_ORIGIN_HOST,
  tls = null,
  sites = [],
}: SitesBindCheck): void {
  if (LOOPBACK_HOSTS.has(host)) return;
  assertNetworkBindIsTlsPreview(channel, host, tls);
  for (const site of sites) {
    if (!site.authToken || site.authToken.length < MIN_PREVIEW_TOKEN_LENGTH) {
      const tokenVariable = site.previewTokenEnv ? ` (${site.previewTokenEnv})` : '';
      throw new Error(
        `Preview on ${host} requires a preview token of at least ${MIN_PREVIEW_TOKEN_LENGTH} characters ` +
          `for site ${site.id}${tokenVariable}.`,
      );
    }
  }
}
