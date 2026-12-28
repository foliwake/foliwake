// `cache.providers` of a site entry (src/sites/config.ts): several purge targets for every
// publication, their validation and their resolved settings.
import type { Env } from '@foliwake/release-formats/brand';
import type { AppHookSettings, CloudflarePlan, SeveralCaches } from '../shared/config.js';
import { appProviderProblems, appsOf } from './app-providers.js';

/** The variable-name form of config.ts (ENV_NAME); repeated here to keep this file free of a cycle. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

/** One entry of `cache.providers`. */
export type RawCacheProvider =
  | { provider: 'varnish'; purgeTokenEnv?: string }
  | { provider: 'cloudflare'; zoneIdEnv: string; purgeTokenEnv: string; plan?: CloudflarePlan; maxAssetBytes?: number }
  | { provider: 'app'; id?: string; url: string; secretEnv: string };

export const providerNamed = <N extends RawCacheProvider['provider']>(list: RawCacheProvider[] | undefined, name: N) =>
  list?.find((entry): entry is Extract<RawCacheProvider, { provider: N }> => entry.provider === name);

const isAppEntry = (entry: RawCacheProvider): entry is Extract<RawCacheProvider, { provider: 'app' }> =>
  entry.provider === 'app';

export function resolveSeveralCaches(list: RawCacheProvider[], env: Env): SeveralCaches {
  const cloudflare = providerNamed(list, 'cloudflare');
  return {
    varnish: providerNamed(list, 'varnish') !== undefined,
    cloudflare: cloudflare
      ? { zoneIdEnv: cloudflare.zoneIdEnv, zoneId: env[cloudflare.zoneIdEnv] ?? null, tokenEnv: cloudflare.purgeTokenEnv, token: env[cloudflare.purgeTokenEnv] ?? null, plan: cloudflare.plan }
      : null,
    apps: appsOf(list.filter(isAppEntry)),
  };
}

export type { AppHookSettings };

function cloudflareProviderProblems(entry: Record<string, unknown>, where: string): string[] {
  const problems: string[] = [];
  if (!ENV_NAME.test(String(entry.zoneIdEnv ?? '')) || !ENV_NAME.test(String(entry.purgeTokenEnv ?? ''))) problems.push(`${where}: a "cloudflare" provider needs "zoneIdEnv" and "purgeTokenEnv" naming environment variables`);
  if (entry.plan !== undefined && !CLOUDFLARE_PLAN_NAMES.includes(String(entry.plan))) problems.push(`${where}: "plan" must be one of ${CLOUDFLARE_PLAN_NAMES.join(', ')}`);
  return problems;
}

function varnishProviderProblems(entry: Record<string, unknown>, where: string): string[] {
  if (entry.purgeTokenEnv === undefined || ENV_NAME.test(String(entry.purgeTokenEnv))) return [];
  return [`${where}: "purgeTokenEnv" must name an environment variable`];
}

export function cacheProvidersProblems(cache: Record<string, unknown>, where: string): string[] {
  const list = cache.providers;
  if (!Array.isArray(list) || list.length === 0) return [`${where}: "cache.providers" must be a non-empty list`];
  const others = Object.keys(cache).filter((key) => key !== 'providers');
  if (others.length > 0) return [`${where}: "cache.providers" replaces ${others.map((key) => `"cache.${key}"`).join(', ')}: give the settings in its entries`];
  const problems: string[] = [];
  const seen = new Set<unknown>();
  for (const entry of list as unknown[]) {
    const provider = isObject(entry) ? entry.provider : undefined;
    const keys = provider === 'app' ? APP_KEYS : PROVIDER_KEYS;
    const unknown = isObject(entry) ? Object.keys(entry).filter((key) => !keys.includes(key)) : [];
    for (const key of unknown) problems.push(`${where}: unknown key "cache.providers[].${key}"`);
    const twice = provider !== 'app' && seen.has(provider);
    problems.push(...(isObject(entry) ? maxAssetBytesProblems(entry, where) : []));
    if (twice) problems.push(`${where}: "cache.providers" lists ${String(provider)} twice`);
    seen.add(provider);
    if (provider === 'cloudflare') problems.push(...cloudflareProviderProblems(entry as Record<string, unknown>, where));
    else if (provider === 'varnish') problems.push(...varnishProviderProblems(entry as Record<string, unknown>, where));
    else if (provider !== 'app') problems.push(`${where}: ${UNKNOWN_PROVIDER}`);
  }
  const apps = list.filter(isObject).filter((entry) => entry.provider === 'app');
  return [...problems, ...appProviderProblems(apps, where)];
}

export const CLOUDFLARE_PLAN_NAMES: readonly string[] = ['free', 'pro', 'business', 'enterprise'] satisfies CloudflarePlan[];


const CACHE_KEYS = ['provider', 'purgeTokenEnv', 'zoneIdEnv', 'plan', 'maxAssetBytes', 'providers'];
const UNKNOWN_PROVIDER = 'each entry of "cache.providers" must name "provider": "varnish", "cloudflare" or "app"';
const PROVIDER_KEYS = ['provider', 'purgeTokenEnv', 'zoneIdEnv', 'plan', 'maxAssetBytes'];
const APP_KEYS = ['provider', 'id', 'url', 'secretEnv'];

/** `maxAssetBytes` says what a Worker sends (delivery-ceiling.ts), so only a `cloudflare` provider has it. */
function maxAssetBytesProblems({ provider, maxAssetBytes: bytes }: JsonObject, where: string): string[] {
  if (bytes === undefined) return [];
  if (provider !== 'cloudflare') return [`${where}: "maxAssetBytes" belongs to a "cloudflare" provider`];
  if (Number.isSafeInteger(bytes) && (bytes as number) > 0) return [];
  return [`${where}: "maxAssetBytes" must be a whole number of bytes over 0, the MAX_ASSET_BYTES of the Worker`];
}

/** Unknown keys of a site's `cache` (nothing unknown is kept, a secret least of all), and its `providers`. */
export function cacheProblems(cache: JsonObject, where: string): string[] {
  const problems = Object.keys(cache).filter((key) => !CACHE_KEYS.includes(key)).map((key) => `${where}: unknown key "cache.${key}"`);
  if (cache.providers === undefined) return [...problems, ...maxAssetBytesProblems(cache, where)];
  return [...problems, ...cacheProvidersProblems(cache, where)];
}
