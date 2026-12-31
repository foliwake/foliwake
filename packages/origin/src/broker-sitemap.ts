// What the read broker gives out of the sitemap of site.yaml: the manifest and the one file of the route it is asked
// for, and only when its own decision (public-sitemap.ts) shows that route to anybody. Delivery's word is not taken.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import type { CompiledGlob } from '@foliwake/release-formats/query';
import { ROBOTS_PATH } from '@foliwake/release-formats/robots-file';
import type { Store } from '@foliwake/versioned-repository/store';

import { hashOf } from './broker-chrome.js';
import type { BrokerRecords } from './broker-records.js';
import { type SitemapRelease, type SitemapReads, publicSitemapFile } from './public-sitemap.js';

interface Parts {
  records: BrokerRecords;
  store: Pick<Store, 'get'>;
  emergencyDeny: readonly CompiledGlob[];
}

/**
 * The sitemap address that the route's answer depends on. The robots.txt names the sitemap when anybody may see its
 * index, so its delivery asks for the manifest as the index's does, and for nothing else of it.
 */
function sitemapRouteOf(route: string, kind: string, release: SitemapRelease): string | null {
  if (route !== ROBOTS_PATH) return route;
  return kind === 'sitemap-manifest' ? (release.sitemap_files?.target ?? null) : null;
}

/**
 * Whether an index, a part or a manifest is what `route` needs of the public sitemap of `release`; null: it is another
 * object.
 */
export function brokerSitemap({ records, store, emergencyDeny }: Parts) {
  const object = async (key: string) => {
    const found = await store.get(key);
    return found.status === 'ok' ? found.body : null;
  };
  const reads: SitemapReads = {
    async codeFiles(codeRelease) {
      const key = `code-releases/${codeRelease}.json`;
      return (await records.readImmutable<{ files: Record<string, string> }>(key)).files;
    },
    accessFile: (codeRelease) => object(`code/${codeRelease}/${ACCESS_FILE}`),
    object,
    closedWithoutRules: true,
  };

  return async (
    object: { kind: string; hash: string },
    route: string,
    release: SitemapRelease,
  ): Promise<boolean | null> => {
    if (object.kind !== 'sitemap' && object.kind !== 'sitemap-manifest') return null;
    // It lists pages without saying which: with any restriction in force none of it is shown.
    if (emergencyDeny.length > 0) return false;
    const asked = sitemapRouteOf(route, object.kind, release);
    if (asked === null) return false;
    const decision = await publicSitemapFile(release, asked, reads);
    if (decision.status !== 'file') return false;
    const digest = object.kind === 'sitemap' ? decision.digest : release.sitemap_files?.manifest;
    return hashOf(digest) === object.hash;
  };
}
