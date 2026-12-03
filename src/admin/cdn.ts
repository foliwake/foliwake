// `GET /api/cdn-providers`: what each site's cache configuration names. It reads the
// configuration file only — never the network, never a credential value (variable names and
// set/missing only). Configured is not verified; only an explicit check
// (POST /api/sites/:id/checks/cdn-cloudflare) contacts a provider.
//
// The caches of a site follow the purger (src/cdn/purger.ts): `cache.providers` lists them;
// `cache.provider: "cloudflare"` is Cloudflare alone; otherwise Local Varnish when the installation
// has one.
import type { Env } from '@foliwake/release-formats/brand';
import type { CloudflarePlan } from '../shared/config.js';
import { isObject, type JsonObject } from './config-file.js';
import { type CredentialRef, type ProjectState, credentialRef } from './views.js';

export type CdnProviderId = 'none' | 'local-varnish' | 'cloudflare' | 'fastly' | 'akamai';
type CdnState = 'not-configured' | 'configured-not-verified';

/** One site's Cloudflare settings as configured: variable names and whether they are set. */
export type CloudflareSiteInspection =
  | { state: 'not-configured' }
  | {
      state: 'configured-not-verified';
      zoneId: CredentialRef | null;
      purgeToken: CredentialRef | null;
      plan: CloudflarePlan | null;
    };

interface SiteCaches {
  caches: CdnProviderId[];
  varnishToken: CredentialRef | null;
  cloudflare: CloudflareSiteInspection;
}

function cloudflareOf(entry: JsonObject, env: Env): CloudflareSiteInspection {
  return {
    state: 'configured-not-verified',
    zoneId: credentialRef(entry.zoneIdEnv, env),
    purgeToken: credentialRef(entry.purgeTokenEnv, env),
    plan: typeof entry.plan === 'string' ? (entry.plan as CloudflarePlan) : null,
  };
}

const notConfigured = (): CloudflareSiteInspection => ({ state: 'not-configured' });

/** A site with `cache.providers`: a purger set of Varnish and/or Cloudflare entries. */
function providerListCaches(entries: unknown[], env: Env): SiteCaches {
  const list = entries.filter(isObject);
  const varnish = list.find((p) => p.provider === 'varnish');
  const cloudflare = list.find((p) => p.provider === 'cloudflare');
  const caches: CdnProviderId[] = [];
  if (varnish) caches.push('local-varnish');
  if (cloudflare) caches.push('cloudflare');
  return {
    caches,
    varnishToken: varnish ? credentialRef(varnish.purgeTokenEnv, env) : null,
    cloudflare: cloudflare ? cloudflareOf(cloudflare, env) : notConfigured(),
  };
}

function siteCaches(raw: JsonObject, env: Env, installationVarnish: boolean): SiteCaches {
  const cache = isObject(raw.cache) ? raw.cache : {};
  if (Array.isArray(cache.providers)) return providerListCaches(cache.providers, env);
  if (cache.provider === 'cloudflare') {
    return { caches: ['cloudflare'], varnishToken: null, cloudflare: cloudflareOf(cache, env) };
  }
  const varnishToken = credentialRef(cache.purgeTokenEnv, env);
  const usesVarnish = installationVarnish || varnishToken !== null;
  return { caches: usesVarnish ? ['local-varnish'] : [], varnishToken, cloudflare: notConfigured() };
}

const stateOf = (configured: boolean): CdnState => (configured ? 'configured-not-verified' : 'not-configured');

/** The provider the installation as a whole corresponds to: Varnish first, then Cloudflare. */
function currentProvider(varnish: boolean, cloudflare: boolean): CdnProviderId {
  if (varnish) return 'local-varnish';
  if (cloudflare) return 'cloudflare';
  return 'none';
}

export function cdnView(state: ProjectState, env: Env) {
  const raw = isObject(state.snapshot.raw) ? state.snapshot.raw : {};
  const cacheUrl = isObject(raw.cache) && typeof raw.cache.url === 'string';
  const sites: Record<string, SiteCaches> = {};
  for (const e of state.entries) sites[e.id] = siteCaches(e.raw, env, cacheUrl);
  const all = Object.values(sites);
  const varnish = cacheUrl || all.some((s) => s.varnishToken !== null);
  const cloudflare = all.some((s) => s.cloudflare.state !== 'not-configured');
  const purgeTokens: Record<string, CredentialRef | null> = {};
  const cloudflareSites: Record<string, CloudflareSiteInspection> = {};
  const cachesBySite: Record<string, { caches: CdnProviderId[] }> = {};
  for (const [id, s] of Object.entries(sites)) {
    purgeTokens[id] = s.varnishToken;
    cloudflareSites[id] = s.cloudflare;
    cachesBySite[id] = { caches: s.caches };
  }
  const varnishInspection = { cacheUrl: state.cacheUrl, state: stateOf(varnish), purgeTokens };
  return {
    current: currentProvider(varnish, cloudflare),
    providers: [
      {
        id: 'none',
        displayName: 'None (direct origin)',
        status: 'available',
        reason: 'Visitors reach the Foliwake live origin directly.',
      },
      // A cache URL or purge-token NAME means "configured", never "working"; no check is run.
      { id: 'local-varnish', displayName: 'Local Varnish', status: 'available', inspection: varnishInspection },
      {
        id: 'cloudflare',
        displayName: 'Cloudflare',
        status: 'available',
        cloudflare: { state: stateOf(cloudflare), sites: cloudflareSites },
      },
    ],
    /** Providers with no adapter yet: named once, not offered. */
    planned: [
      { id: 'fastly', displayName: 'Fastly' },
      { id: 'akamai', displayName: 'Akamai' },
    ],
    /** The caches each site's publications purge (several: a purger set). */
    sites: cachesBySite,
  };
}
