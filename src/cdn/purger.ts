// The cache purger every entry point uses (CLI, dashboard, Drupal integration).
import { readFile } from 'node:fs/promises';

import type { Purger } from '../publish/index.js';
import type { CloudflarePlan, PublishConfig, SeveralCaches } from '../shared/config.js';
import type { CredentialedSite } from '../sites/config.js';
import type { CredentialProvider } from '../credentials/types.js';
import { type AppMemberContext, appMembersOf } from './app-members.js';

// The cache purger of a command:
// - the site names `cache.provider: cloudflare`: the Cloudflare purger (cloudflare.ts);
// - a token is available: the Varnish purger. The token is the value of the
//   site's `cache.purgeTokenEnv`, else the file `pnpm cache:up --config`
//   generated in `<stateDir>/cache/purge-token`;
// - the site names `cache.purgeTokenEnv` but that variable is not set: the
//   cache is configured but cannot be purged; every purge fails with that
//   reason, so refreshes stay pending (retried durably), never acknowledged;
// - the site names `cache.providers`: each one it lists, as above, except that a listed cache with no
//   token never means "no cache". Each keeps its own refresh rows, and publications purge them all;
// - no token at all: null — treated as "no cache", so live commits need no
//   refresh (`not_required`) and nothing is queued for a cache configured
//   later. This holds even when the project has a shared `cache.url`: a site
//   without a purge token is never purged (the admin warns about it,
//   SiteView.cachePurgeToken `none`).
type CacheSettings = PublishConfig['cache'] | CredentialedSite['cache'];

/** Whether this site purges a Worker's cache. */
export function purgesCloudflare(config: { cache: CacheSettings }): boolean {
  return config.cache.provider === 'cloudflare' || Boolean(config.cache.several?.cloudflare);
}

/**
 * Whether the admin must keep this site's refresh queue running: a Worker's cache, or an app subscriber
 * (a hook that failed while the app was down would otherwise wait for the next publication).
 */
export function needsRefreshRunner(config: { cache: CacheSettings }): boolean {
  return purgesCloudflare(config) || (config.cache.several?.apps?.length ?? 0) > 0;
}

interface CloudflareSettings {
  zoneId?: string | null;
  zoneIdEnv?: string;
  token: string | null;
  tokenEnv?: string | null;
  plan?: CloudflarePlan;
}

async function cloudflarePurger({ zoneId, zoneIdEnv, token, tokenEnv, plan }: CloudflareSettings): Promise<Purger> {
  if (zoneId && token) {
    const { createCloudflarePurger } = await import('./cloudflare.js');
    return createCloudflarePurger({ zoneId, token, plan });
  }
  // Configured but not usable: refreshes stay pending, never "no cache".
  return {
    kind: 'cloudflare',
    target: `cloudflare ${zoneIdEnv}`,
    singlePurge: true,
    async purge() {
      throw new Error(`the Cloudflare purge settings are not available: environment variables ${zoneIdEnv} and ${tokenEnv} must be set`);
    },
  };
}

function unusableVarnishPurger(cache: CacheSettings, reason: string): Purger {
  return {
    kind: 'varnish',
    target: `varnish ${cache.url.replace(/\/+$/, '')}`,
    async purge() {
      throw new Error(reason);
    },
  };
}

async function varnishPurger(cache: CacheSettings): Promise<Purger | null> {
  const token = cache.token ?? (await readFile(cache.tokenFile, 'utf8').then((t) => t.trim()).catch(() => null));
  if (token) {
    const { createVarnishPurger } = await import('./varnish.js');
    return createVarnishPurger({ endpoint: cache.url, token });
  }
  const tokenEnv = cache.tokenEnv;
  if (tokenEnv) {
    return unusableVarnishPurger(cache, `the cache purge token is not available: environment variable ${tokenEnv} (cache.purgeTokenEnv) is not set`);
  }
  return null;
}

/** Several caches purged on every publication. Each keeps its own refresh rows (publish/index.ts). */
export function createPurgerSet(members: readonly Purger[]): Purger {
  return {
    kind: 'set',
    target: members.map((member) => member.target ?? member.kind ?? 'custom').join(' + '),
    members,
    async purge() {
      throw new Error('a set of caches is purged one cache at a time, each from its own refresh row');
    },
  };
}

// Caches first, apps last: an app's row waits for the caches' final purges (contract §8.7).
async function purgersOfSeveral(
  cache: CacheSettings,
  several: SeveralCaches,
  context: AppMemberContext,
): Promise<Purger[]> {
  const members: Purger[] = [];
  if (several.varnish) {
    // A listed cache with no token is a cache that cannot be purged, never "no cache".
    const varnish = await varnishPurger(cache);
    members.push(varnish ?? unusableVarnishPurger(cache, 'the Varnish purge token is not available: set purgeTokenEnv in its "cache.providers" entry, or run `pnpm cache:up`'));
  }
  if (several.cloudflare) members.push(await cloudflarePurger(several.cloudflare));
  return [...members, ...appMembersOf(cache, several, context)];
}

/** `liveHosts`: the Host the app hook's cache check sends; `credentials`: resolves app hook secrets. */
export interface PurgerSite {
  cache: CacheSettings;
  site?: string;
  liveHosts?: readonly string[];
}

export async function cachePurger(
  config: PurgerSite,
  options: { credentials?: CredentialProvider } = {},
): Promise<Purger | null> {
  const { cache } = config;
  if (cache.several) {
    const context = { site: config.site ?? '', host: config.liveHosts?.[0] ?? null, credentials: options.credentials };
    const members = await purgersOfSeveral(cache, cache.several, context);
    if (members.length === 0) return null;
    return members.length === 1 ? members[0] : createPurgerSet(members);
  }
  if (cache.provider === 'cloudflare') return cloudflarePurger(cache);
  return varnishPurger(cache);
}
