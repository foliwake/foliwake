import { putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';
import type { StoreToken } from '../store/types.js';
import type { PublishIntent } from './db.js';
import type { PublishError } from './errors.js';
import { required } from './facts.js';
import { writePreviewEvidence } from './preview-evidence.js';
import type { PublisherCore } from './publisher-core.js';
import { contentReleaseKey, newSiteReleaseId, siteReleaseKey } from './records.js';
import { onlyRedirects, reportFallback } from './redirect-activation.js';
import type { sitemapReplacement } from './sitemap-replacement.js';
import { SitemapLeftOut } from './sitemap-steps.js';
import type { PublisherSteps } from './step-types.js';

type Steps = Pick<
  PublisherSteps,
  'requireLive' | 'liveRedirects' | 'previewTable' | 'recheckLinkedFiles' | 'prefixOf' | 'terminal' | 'commitLoop'
> &
  ReturnType<typeof sitemapReplacement>;

/** Only after the fence has proved that the first write cannot land. Keep the prepared content and code,
 * give the replacement its own immutable release and run all commit checks again. Never read today's table. */
export function redirectRecovery(core: PublisherCore, steps: Steps) {
  const { store, db, ts, readRecord } = core;
  async function afterFence(intent: PublishIntent, token: StoreToken, refusal: PublishError) {
    if (refusal instanceof SitemapLeftOut) {
      intent.base = { ...required(intent.base, 'base', intent), ref_token: token };
      return steps.commitWithoutSitemap(intent, refusal);
    }
    const refused = refusal.code === 'PUBLISH_REDIRECTS_UNSUPPORTED' || refusal.code === 'PUBLISH_REDIRECTS_INVALID';
    if (!refused || onlyRedirects(intent)) return steps.terminal(intent, 'failed', refusal.code, refusal.message);
    const base = required(intent.base, 'base', intent);
    const target = required(intent.target, 'target', intent);
    const prefix = steps.prefixOf(intent);
    const release = await readRecord('site-release', siteReleaseKey(target.site_release, prefix));
    const replacement = { ...release };
    delete replacement.redirects;
    const content = await readRecord('content-release', contentReleaseKey(target.content_release, prefix));
    const siteRelease = newSiteReleaseId();
    intent.base = { ...base, ref_token: token };
    intent.target = { ...target, site_release: siteRelease };
    delete intent.redirect_selection;
    reportFallback(intent, 'Kept the previous redirects. ' + refusal.message);
    db.saveIntent(intent, ts(), 'rebasing');
    if (prefix) {
      intent.refresh_redirects = false;
      await steps.previewTable(intent, replacement, async () => content.entries);
      await writePreviewEvidence(core, intent, target.content_release, siteRelease);
    } else {
      const live = await steps.requireLive();
      if (live.token !== token || live.srId !== base.site_release) {
        return steps.terminal(intent, 'superseded', 'PUBLISH_SUPERSEDED', 'Live changed during recovery.');
      }
      const scope = required(intent.invalidation, 'invalidation', intent);
      const added = new Set(intent.redirect_urls);
      scope.urls = scope.urls.filter((url) => !added.has(url));
      await steps.liveRedirects(intent, replacement, live, content.entries);
    }
    await putSiteRelease(store, prefix ? 'preview' : 'live', siteRelease, replacement);
    await steps.recheckLinkedFiles(intent);
    db.saveIntent(intent, ts(), 'prepared');
    return steps.commitLoop(intent);
  }
  return { afterFence };
}
