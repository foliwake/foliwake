// What the read broker gives out of the sitemap of site.yaml: the manifest and the one file of the route it is asked
// for, and only when its own decision (public-sitemap.ts) shows that route to anybody. Delivery's word is not taken.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import type { CompiledGlob } from '@foliwake/release-formats/query';
import type { Store } from '@foliwake/versioned-repository/store';

import { hashOf } from './broker-chrome.js';
import type { BrokerRecords } from './broker-records.js';
import { type SitemapRelease, type SitemapReads, publicSitemapFile } from './public-sitemap.js';

interface Parts {
  records: BrokerRecords;
  store: Pick<Store, 'get'>;
  emergencyDeny: readonly CompiledGlob[];
  isOn: boolean;
}

/**
 * Whether an index, a part or a manifest is what `route` needs of the public sitemap of `release`; null: it is another
 * object, or the option `sitemaps` is off.
 */
export function brokerSitemap({ records, store, emergencyDeny, isOn }: Parts) {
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
    if (!isOn || (object.kind !== 'sitemap' && object.kind !== 'sitemap-manifest')) return null;
    // It lists pages without saying which: with any restriction in force none of it is shown.
    if (emergencyDeny.length > 0) return false;
    const decision = await publicSitemapFile(release, route, reads);
    if (decision.status !== 'file') return false;
    const digest = object.kind === 'sitemap' ? decision.digest : release.sitemap_files?.manifest;
    return hashOf(digest) === object.hash;
  };
}
