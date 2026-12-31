// What the read broker gives out of the sitemap of site.yaml: the manifest and the one file of the route it is asked
// for, and only when its own decision (public-sitemap.ts) shows that route to anybody. Delivery's word is not taken.
import type { AccessConfig } from '@foliwake/release-formats/access';
import type { CompiledGlob } from '@foliwake/release-formats/query';
import type { Store } from '@foliwake/versioned-repository/store';

import { hashOf } from './broker-chrome.js';
import type { BrokerRecords } from './broker-records.js';
import { type SitemapRelease, type SitemapReads, publicSitemapFile } from './public-sitemap.js';

interface Parts {
  records: BrokerRecords;
  store: Pick<Store, 'get'>;
  accessRules(release: { code_release: string }): Promise<AccessConfig | null>;
  emergencyDeny: readonly CompiledGlob[];
}

/** Whether the object with this hash is one that `route` needs of the public sitemap of `release`. */
export function brokerSitemap({ records, store, accessRules, emergencyDeny }: Parts) {
  const reads: SitemapReads = {
    async codeFiles(codeRelease) {
      const key = `code-releases/${codeRelease}.json`;
      return (await records.readImmutable<{ files: Record<string, string> }>(key)).files;
    },
    accessRules: (codeRelease) => accessRules({ code_release: codeRelease }),
    async object(key) {
      const found = await store.get(key);
      return found.status === 'ok' ? found.body : null;
    },
    closedWithoutRules: true,
  };

  return async (object: { kind: string; hash: string }, route: string, release: SitemapRelease): Promise<boolean> => {
    if (object.kind !== 'sitemap' && object.kind !== 'sitemap-manifest') return false;
    // It lists pages without saying which: with any restriction in force none of it is shown.
    if (emergencyDeny.length > 0) return false;
    const decision = await publicSitemapFile(release, route, reads);
    if (decision.status !== 'file') return false;
    const digest = object.kind === 'sitemap' ? decision.digest : release.sitemap_files!.manifest;
    return hashOf(digest) === object.hash;
  };
}
