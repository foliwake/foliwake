// The app subscribers of a site's purger set (contract §8.7, src/cdn/app-hook.ts). Each signs its hook
// with a secret resolved through the CredentialProvider when the hook is sent (`foliwake credential set`),
// so a replaced secret is used without a restart. The cache check reads through the site's Varnish
// (`cache.url`, Host = the first live host) when Varnish is listed; otherwise hooks say `verified: false`.
import type { Purger } from '../publish/purge-types.js';
import type { PublishConfig, SeveralCaches } from '../shared/config.js';
import type { CredentialProvider } from '../credentials/types.js';
import { credentialProviderFor } from '../credentials/provider.js';
import { hooksAllowPrivate } from '../shared/hook-address.js';
import type { Env } from '@foliwake/release-formats/brand';
import { createAppNotifier } from './app-hook.js';
import { cacheProbe } from './cache-sample.js';

export interface AppMemberContext {
  site: string;
  /** The site's first live host; null: no cache check. */
  host: string | null;
  credentials?: CredentialProvider;
}

type CacheUrl = Pick<PublishConfig['cache'], 'url'>;

function probeFor(cache: CacheUrl, several: SeveralCaches, host: string | null) {
  if (!several.varnish || host === null || !cache.url) return null;
  return cacheProbe(cache.url, host);
}

export function appMembersOf(cache: CacheUrl, several: SeveralCaches, context: AppMemberContext): Purger[] {
  const apps = several.apps ?? [];
  if (apps.length === 0) return [];
  const credentials = context.credentials ?? credentialProviderFor(process.env as Env);
  const probe = probeFor(cache, several, context.host);
  return apps.map((app) =>
    createAppNotifier({
      id: app.id,
      url: app.url,
      secretName: app.secretEnv,
      secret: () => credentials.resolve({ site: context.site, name: app.secretEnv }),
      probe,
      allowPrivate: hooksAllowPrivate(),
    }),
  );
}
