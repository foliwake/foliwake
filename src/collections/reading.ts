// How a publisher reads collections (structured-content.md §5.3, §5.5): one table reader per preparation, made from
// the snapshots that operation pinned its pages with, so pages and tables always come from one selection; and P6,
// the site's credential values that no projected value may hold.
import type { LeaksSecret } from '@foliwake/tabular-core';

import { credentialProviderFor } from '../credentials/provider.js';
import type { Site } from '../sites/config.js';
import { secretMatcher } from '../tabular/site-secrets.js';
import { tableOnlyChange } from './snapshot-change.js';
import { folderTables, type CollectionTables, type PinnedSnapshots, siteTables } from './table-source.js';

/** What a publisher reads collections with: the site setting `collections` turns it on. */
export interface CollectionReading {
  /** The tables of one preparation: those of the snapshots it pinned; null: the selections when first read. */
  tables(pinned: PinnedSnapshots | null): CollectionTables;
  /** P6: the site's credential values as they are now; called once per preparation. */
  secrets(): Promise<LeaksSecret>;
  /**
   * Whether two snapshots of a source differ in their raw tables only (snapshot-change.ts); absent: never, so a
   * reviewed publication needs the snapshots it was built from.
   */
  tableOnlyChange?(source: string, reviewed: string, now: string): Promise<boolean>;
}

/** The resolved credential values a site entry holds: storage keys, preview and cache tokens, zone IDs. */
function resolvedValues(site: Site): unknown[] {
  const cache = site.cache;
  const cloudflare = cache.several?.cloudflare;
  const single = cache as { zoneId?: string | null };
  const values = [site.store?.accessKeyId, site.store?.secretAccessKey, site.previewToken, cache.token];
  return [...values, single.zoneId, cloudflare?.zoneId, cloudflare?.token];
}

/**
 * The credential variables a site entry names (src/sites/credential-env.ts credentialFields, as resolved): the
 * storage keys' variables, the preview token, the cache's token and zone, the Cloudflare provider's zone and token, every app hook's signing
 * secret, and its sources' credentials.
 */
function credentialNames(site: Site): unknown[] {
  const cache = site.cache as { tokenEnv?: string | null; zoneIdEnv?: string } & Site['cache'];
  const cloudflare = cache.several?.cloudflare;
  const apps = (cache.several?.apps ?? []).map((app) => app.secretEnv);
  const sources = site.sources.flatMap((source) => Object.values(source.credentials ?? {}));
  return [
    ...(site.storageKeyEnvs ?? []),
    site.previewTokenEnv,
    cache.tokenEnv,
    cache.zoneIdEnv,
    cloudflare?.zoneIdEnv,
    cloudflare?.tokenEnv,
    ...apps,
    ...sources,
  ];
}

/** Every credential value a site names, resolved now through the credential provider (values change: no cache). */
export async function siteSecretValues(site: Site, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const provider = credentialProviderFor(env);
  const words = resolvedValues(site);
  for (const name of new Set(credentialNames(site))) {
    if (typeof name === 'string' && name !== '') words.push(await provider.resolve({ site: site.id, name }));
  }
  return [...new Set(words.filter((word): word is string => typeof word === 'string' && word !== ''))];
}

/**
 * The collections of a configured site: its sources' tables, and its credential values, resolved again for every
 * preparation (a rotated credential is checked at once).
 */
export function siteReading(site: Site, env: NodeJS.ProcessEnv = process.env): CollectionReading {
  return {
    tables: (pinned) => siteTables(site, pinned),
    secrets: async () => secretMatcher(await siteSecretValues(site, env)),
    tableOnlyChange: (source, reviewed, now) => tableOnlyChange(site, source, reviewed, now),
  };
}

/** The collections of a folder (a publisher over a fixed content root, tests), with the values given as secrets. */
export function folderReading(root: string, secretValues: readonly string[] = []): CollectionReading {
  return { tables: () => folderTables(root), secrets: async () => secretMatcher([...secretValues]) };
}
