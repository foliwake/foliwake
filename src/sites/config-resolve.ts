// A resolved site (config.ts): absolute paths, the storage target and credentials read from the
// environment, and the listener settings of the project. Only parseProjectConfig() calls it.

import path from 'node:path';

import { type Env, envName, setting } from '@foliwake/release-formats/brand';
import { siteContentRoot, siteSources } from './content-config.js';
import type { ResolvedSiteAddresses } from './addresses.js';
import { normalizeSitemapOrigin } from '../publish/indexes.js';
import { DEFAULT_CODE_RELEASE } from './code-release.js';
import { dataSettingOf, sourceDataOf } from './file-settings.js';
import { deliveryCeilingSetting } from './delivery-ceiling.js';
import { collectionsSettingOf } from './collections-setting.js';
import { resolveImageLoading, resolveImageResize } from '../media/resize.js';
import { storageTarget } from './storage-config.js';
import { providerNamed, resolveSeveralCaches } from './cache-providers.js';
import type { EffectiveSiteConfig, RawSiteStorage, Site, SiteStoreConfig, TopLevel } from './config-types.js';

/**
 * FOLIWAKE_PUBLIC_SITE_PORT: the port browsers reach live and preview on when one listener serves them
 * all behind a published port (`foliwake server` sets it from FOLIWAKE_PUBLIC_ORIGIN). Null when unset;
 * an invalid value is a problem of the configuration.
 */
export function publicSitePortOf(env: Env, problems: string[]): number | null {
  const value = setting('PUBLIC_SITE_PORT', env);
  if (value === undefined || value === '') return null;
  const port = Number(value);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  problems.push(`FOLIWAKE_PUBLIC_SITE_PORT must be a port number from 1 to 65535; got ${JSON.stringify(value)}`);
  return null;
}

export function resolveFrom(dir: string, value: string): string {
  return path.resolve(dir, value);
}

// A site's bucket settings. Without key variables: FOLIWAKE_S3_* or the local test keys (a loopback
// endpoint only, storage-config.ts).
function siteStoreOf(storage: RawSiteStorage, env: Env): SiteStoreConfig {
  const secret = (envName: string | undefined, settingName: string, fallback: string): string | null =>
    envName ? (env[envName] ?? null) : (setting(settingName, env) ?? fallback);
  return {
    endpoint: storage.endpoint,
    bucket: storage.bucket,
    region: storage.region ?? 'us-east-1',
    accessKeyId: secret(storage.accessKeyEnv, 'S3_ACCESS_KEY', 'foliwake-local-access'),
    secretAccessKey: secret(storage.secretKeyEnv, 'S3_SECRET_KEY', 'foliwake-local-secret-not-for-production'),
    timeoutMs: Number(setting('S3_TIMEOUT_MS', env) ?? 10000),
  };
}

/** The variables a site's storage keys are read from: its own, else the engine's defaults (FOLIWAKE_S3_*). */
function storageKeyEnvsOf(storage: RawSiteStorage): string[] {
  return [storage.accessKeyEnv ?? envName('S3_ACCESS_KEY'), storage.secretKeyEnv ?? envName('S3_SECRET_KEY')];
}

/** The site's branches: its default one, the one `code deploy` releases from, and a built site's build prefix. */
function codeBranches(code: EffectiveSiteConfig['code']): Pick<Site, 'defaultBranch' | 'deployBranch' | 'buildPrefix'> {
  const defaultBranch = code.defaultBranch ?? 'main';
  return { defaultBranch, deployBranch: code.deployBranch ?? defaultBranch, buildPrefix: code.buildPrefix ?? null };
}

// A site that names its own credential variables uses only those: global FOLIWAKE_S3_* keys or the local test keys
// never replace them silently. Missing ones are reported by selectSite() and `serve`, not here, so other sites stay
// usable.
function missingCredentialsOf(site: EffectiveSiteConfig, env: Env): string[] {
  const names = [site.storage?.accessKeyEnv, site.storage?.secretKeyEnv];
  return names.filter((name): name is string => Boolean(name && !env[name]));
}

export function siteRuntime({
  site,
  addresses,
  dir,
  env,
  top,
}: {
  site: EffectiveSiteConfig;
  addresses: ResolvedSiteAddresses;
  dir: string;
  env: Env;
  top: TopLevel;
}): Site {
  const get = <T>(name: string, fallback: T): string | T => setting(name, env) ?? fallback;
  const state = resolveFrom(dir, site.stateDir);
  const sources = siteSources(site.id, site.sources, dir, sourceDataOf(site, top.fileCeilings));
  const varnishTokenEnv = site.cache?.providers
    ? providerNamed(site.cache.providers, 'varnish')?.purgeTokenEnv
    : site.cache?.purgeTokenEnv;
  return {
    id: site.id,
    ...(site.org === undefined ? {} : { org: site.org }),
    site: site.id,
    configFile: top.file,
    configDir: dir,
    codeRoot: resolveFrom(dir, site.code.root),
    contentRoot: siteContentRoot(sources, state),
    sources,
    repository: site.code.repository ?? null,
    ...codeBranches(site.code),
    liveHosts: [...site.liveHosts],
    previewBaseHost: site.previewBaseHost,
    previewBaseHosts: [...top.previewBaseHosts],
    store: site.storage ? siteStoreOf(site.storage, env) : null,
    storageTarget: site.storage ? storageTarget(site.storage) : null,
    missingCredentials: missingCredentialsOf(site, env),
    storageKeyEnvs: site.storage ? storageKeyEnvsOf(site.storage) : [],
    stateDir: state,
    dbPath: path.join(state, 'publisher.sqlite'),
    mediaCacheDir: path.join(state, 'cache', 'media'),
    imageResize: resolveImageResize(site.media),
    imageLoading: resolveImageLoading(site.media),
    settleDelayMs: Number(get('SETTLE_DELAY_MS', 15000)),
    lockWaitMs: Number(get('LOCK_WAIT_MS', 60000)),
    originPort: top.sitePort ?? top.livePort,
    previewPort: top.sitePort ?? top.previewPort,
    previewToken: site.previewTokenEnv ? (env[site.previewTokenEnv] ?? null) : null,
    previewTokenEnv: site.previewTokenEnv ?? null,
    previewUrl: site.previewUrl ?? null,
    liveUrl: site.liveUrl ?? null,
    branchHostDomain: site.branchHostDomain ?? null,
    addresses,
    sitemapOrigin: site.sitemap ? normalizeSitemapOrigin(site.sitemap.origin) : null,
    codeRelease: site.codeRelease ?? DEFAULT_CODE_RELEASE,
    ...dataSettingOf(site, top.fileCeilings),
    ...collectionsSettingOf(site),
    ...deliveryCeilingSetting(site.cache),
    ...(site.draftPicturesDir === undefined ? {} : { draftPicturesDir: resolveFrom(dir, site.draftPicturesDir) }),
    ...(site.snapshots === undefined ? {} : { snapshots: site.snapshots }),
    ...(site.operationDetails === undefined ? {} : { operationDetails: site.operationDetails }),
    rescanIntervalMs: Number(get('RESCAN_INTERVAL_MS', 30000)),
    cache: {
      url: top.cacheUrl,
      port: Number(new URL(top.cacheUrl).port || 80),
      tokenFile: path.join(state, 'cache', 'purge-token'),
      token: varnishTokenEnv ? (env[varnishTokenEnv] ?? null) : null,
      tokenEnv: varnishTokenEnv ?? null,
      ...(site.cache?.providers ? { several: resolveSeveralCaches(site.cache.providers, env) } : {}),
      ...(site.cache?.provider === 'cloudflare' && site.cache.zoneIdEnv
        ? {
            provider: 'cloudflare' as const,
            zoneIdEnv: site.cache.zoneIdEnv,
            zoneId: env[site.cache.zoneIdEnv] ?? null,
            plan: site.cache.plan,
          }
        : {}),
    },
  };
}
