// The sitemap of site.yaml in the operations that make a site release for live: built from the final pair of content
// and code each time, never copied, also by a rollback and after a rebase. A site without the line costs nothing
// here: no request, no field.
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import * as timings from '../observability/timings.js';
import { canonicalJson } from '../shared/canonical.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentReleaseRecord, SiteReleaseRecord } from './records.js';
import { type SitemapBuild, type SitemapPlan, type SitemapSide, planSitemap } from './sitemap-build.js';
import { purgeSitemap } from './sitemap-purge.js';
import { type SideSteps, sitemapSides } from './sitemap-sides.js';
import { type SitemapStoreSteps, sitemapStore } from './sitemap-store.js';
import { widerSitemap } from './sitemap-wider.js';

export type SitemapStepOptions = SideSteps & SitemapStoreSteps;

const OFF_NOTE =
  'The code that was live is damaged, so it is not known which pages its sitemap showed. This release has no ' +
  'sitemap; the next publication or code release builds it again.';

const originOf = (intent: PublishIntent): string | null => intent.live_origin ?? null;

function planOf(side: SitemapSide, code: CodeReleaseId, origin: string | null): Promise<SitemapPlan> {
  if (side.access.state === 'unreadable') {
    const message = `Code release ${code}: ${side.access.problem}; no sitemap can be built from it.`;
    throw new PublishError('PUBLISH_INDEX_INVALID', message);
  }
  return timings.phase('sitemap.build', async () => planSitemap(side, origin));
}

/** What the site release says: always the address, and the files when there are any. */
function entryOf({ setting }: SitemapSide, origin: string | null, build?: SitemapBuild): SitemapFilesEntry {
  return build?.entry ?? { origin, target: setting.target, parts: 0, urls: 0 };
}

const isRollback = ({ kind }: PublishIntent): boolean => kind === 'rollback_full' || kind === 'rollback_code';

export function sitemapSteps(core: PublisherCore, options: SitemapStepOptions) {
  const { sideOf, liveSitemapOf } = sitemapSides(core, options);
  const { storeSitemap, requireSitemap } = sitemapStore(core, options);

  /** Whether a rollback may show `build`. False: live is damaged, and the release goes without a sitemap. */
  async function mayShow(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    side: SitemapSide,
    build: SitemapBuild,
  ): Promise<boolean> {
    const now = await liveSitemapOf(live, originOf(intent));
    if (now === null) return false;
    const wider = widerSitemap(now, sr, side, build);
    if (wider === null || wider.accept === intent.accept_wider_sitemap) return true;
    intent.wider_sitemap = wider;
    throw new PublishError(
      'SITEMAP_WIDER',
      `After this rollback the sitemap would name ${wider.count} page(s) that live does not show in it now. ` +
        'Live is unchanged. Look at the pages, and confirm exactly this result to go on.',
    );
  }

  /**
   * The sitemap of the release `sr` is about to be: its files stored, its field set. A rollback that would show more
   * than live does is refused here, before anything of the release is live. `setting`: the line of the release's code,
   * when the caller knows it (null: it has none).
   */
  async function releaseSitemap(...args: Parameters<typeof buildSitemap>): Promise<void> {
    await buildSitemap(...args);
    const [intent, sr, live] = args;
    purgeSitemap(required(intent.invalidation, 'invalidation', intent), live.sr.sitemap_files, sr.sitemap_files);
  }

  async function buildSitemap(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    entries: ContentReleaseRecord['entries'],
    setting?: SitemapSetting | null,
  ): Promise<void> {
    delete intent.sitemap_manifest;
    delete intent.sitemap_off;
    const side = await sideOf({ code: sr.code_release, entries, setting });
    if (side === null) return;
    const origin = originOf(intent);
    const { build } = await planOf(side, sr.code_release, origin);
    const isOff = build !== undefined && isRollback(intent) && !(await mayShow(intent, sr, live, side, build));
    if (isOff) intent.sitemap_off = OFF_NOTE;
    sr.sitemap_files = isOff ? entryOf(side, null) : entryOf(side, origin, build);
    if (build && !isOff) {
      await timings.phase('sitemap.upload', () => storeSitemap(build, live));
      intent.sitemap_manifest = build.entry.manifest;
    }
    // Every page names its canonical address, which moved with the origin. A release without the field had other code.
    const before = live.sr.sitemap_files;
    const isMoved = before !== undefined && before.origin !== sr.sitemap_files.origin;
    if (isMoved) required(intent.invalidation, 'invalidation', intent).all_html = true;
  }

  /**
   * Whether live's own content and code would have another sitemap now: its address changed, or was set or removed.
   * Then an operation that changes nothing else still makes a release. A site whose code does not ask costs no read:
   * the release of one that asks has the field, also without files.
   */
  async function isSitemapStale(intent: PublishIntent, { sr, cr }: LiveState): Promise<boolean> {
    if (sr.sitemap_files === undefined) return false;
    const origin = originOf(intent);
    if (sr.sitemap_files.origin !== origin) return true;
    const side = await sideOf({ code: sr.code_release, entries: cr.entries });
    if (side === null) return false;
    const { build } = await planOf(side, sr.code_release, origin);
    return canonicalJson(entryOf(side, origin, build)) !== canonicalJson(sr.sitemap_files);
  }

  return { releaseSitemap, isSitemapStale, requireSitemap };
}
