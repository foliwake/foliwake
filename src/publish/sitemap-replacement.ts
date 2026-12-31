// A prepared rollback whose sitemap is not whole in the store any more goes live without one. The release that names the
// lost files never changes, so another one takes its place, with the same content and code. Only for a rollback of
// which no write can land any more: none was sent yet, or a fence took its place (commit-unknown.ts).
import { putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';

import type { PublishIntent } from './db.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { newSiteReleaseId, siteReleaseKey } from './records.js';
import { purgeSitemap } from './sitemap-purge.js';
import { type SitemapLeftOut, leaveOutSitemap } from './sitemap-steps.js';
import type { PublisherSteps } from './step-types.js';

export function sitemapReplacement(core: PublisherCore, { commitLoop }: Pick<PublisherSteps, 'commitLoop'>) {
  const { store, db, ts, readRecord } = core;

  /** Commits the prepared pair again without its sitemap, through every check of a commit. */
  async function commitWithoutSitemap(intent: PublishIntent, { message }: SitemapLeftOut): Promise<PublishResult> {
    const target = required(intent.target, 'target', intent);
    const prepared = await readRecord('site-release', siteReleaseKey(target.site_release));
    const replacement = { ...prepared };
    const { target: address } = required(prepared.sitemap_files, 'sitemap_files', intent);
    leaveOutSitemap(intent, replacement, address, message);
    const scope = required(intent.invalidation, 'invalidation', intent);
    purgeSitemap(scope, prepared.sitemap_files, replacement.sitemap_files);
    const siteRelease = newSiteReleaseId();
    intent.target = { ...target, site_release: siteRelease };
    db.saveIntent(intent, ts(), 'rebasing');
    await putSiteRelease(store, 'live', siteRelease, replacement);
    db.saveIntent(intent, ts(), 'prepared');
    return commitLoop(intent);
  }

  return { commitWithoutSitemap };
}
