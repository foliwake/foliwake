// How a publisher reads collections (structured-content.md §5.3, §5.5): one table reader per preparation, made from
// the snapshots that operation pinned its pages with, so pages and tables always come from one selection; and P6,
// the site's credential values that no projected value may hold.
import type { LeaksSecret } from '@foliwake/tabular-core';

import { credentialProviderFor } from '../credentials/provider.js';
import type { Site } from '../sites/config.js';
import { secretMatcher } from '../tabular/site-secrets.js';
import { folderTables, type CollectionTables, type PinnedSnapshots, siteTables } from './table-source.js';

/** What a publisher reads collections with: the site setting `collections` turns it on. */
export interface CollectionReading {
  /** The tables of one preparation: those of the snapshots it pinned; null: the selections when first read. */
  tables(pinned: PinnedSnapshots | null): CollectionTables;
  /** P6: a projected value that holds one of the site's credential values refuses its collection. */
  secrets(): Promise<LeaksSecret>;
}

/** The credential values a site names: its storage keys, its tokens, and its sources' credentials. */
export async function siteSecretValues(site: Site, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const cache = site.cache as { token?: string | null; several?: { cloudflare?: { token?: string | null } } };
  const words = [site.store?.accessKeyId, site.store?.secretAccessKey, site.previewToken];
  words.push(cache.token, cache.several?.cloudflare?.token);
  const provider = credentialProviderFor(env);
  for (const source of site.sources) {
    for (const name of Object.values(source.credentials ?? {}))
      words.push(await provider.resolve({ site: site.id, name }));
  }
  return [...new Set(words.filter((word): word is string => typeof word === 'string' && word !== ''))];
}

/** A value computed once, when first asked for. */
function once<T>(compute: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= compute());
}

/** The collections of a configured site: its sources' tables, its credential values. */
export function siteReading(site: Site): CollectionReading {
  return {
    tables: (pinned) => siteTables(site, pinned),
    secrets: once(async () => secretMatcher(await siteSecretValues(site))),
  };
}

/** The collections of a folder (a publisher over a fixed content root, tests), with the values given as secrets. */
export function folderReading(root: string, secretValues: readonly string[] = []): CollectionReading {
  return { tables: () => folderTables(root), secrets: async () => secretMatcher([...secretValues]) };
}
