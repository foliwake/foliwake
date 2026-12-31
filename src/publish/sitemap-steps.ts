// The sitemap of site.yaml in the operations that make a site release for live: built from the final pair of content
// and code each time, never copied, also by a rollback and after a rebase. So it never lists a page that a stranger
// cannot open by the rules of the same release; what an emergency restriction closes is the delivery's to keep out. A
// site without the line costs nothing here: no request, no field.
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import * as timings from '../observability/timings.js';
import { canonicalJson } from '../shared/canonical.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentReleaseRecord, SiteReleaseRecord } from './records.js';
import { type SitemapPlan, type SitemapSide, planSitemap } from './sitemap-build.js';
import { purgeSitemap } from './sitemap-purge.js';
import { type SideSteps, sitemapSides } from './sitemap-sides.js';
import { type SitemapStoreSteps, sitemapStore } from './sitemap-store.js';

export type SitemapStepOptions = SideSteps & SitemapStoreSteps;

const originOf = (intent: PublishIntent): string | null => intent.live_origin ?? null;

function unusableRules(code: CodeReleaseId, problem: string): PublishError {
  return new PublishError('PUBLISH_INDEX_INVALID', `Code release ${code}: ${problem}; no sitemap can go with it.`);
}

function planOf(side: SitemapSide, code: CodeReleaseId, origin: string | null): Promise<SitemapPlan> {
  if (side.access.state === 'unreadable') throw unusableRules(code, side.access.problem);
  return timings.phase('sitemap.build', async () => planSitemap(side, origin));
}

/** What the site release says: always the live address, and the files or why there are none. */
function entryOf({ setting }: SitemapSide, origin: string | null, { build, none }: SitemapPlan): SitemapFilesEntry {
  return build?.entry ?? { origin, target: setting.target, parts: 0, urls: 0, none };
}

const isRollback = ({ kind }: PublishIntent): boolean => kind === 'rollback_full' || kind === 'rollback_code';

/** A rollback repairs a site: a sitemap that cannot be built leaves it without one, and never stops it. */
async function planForRelease(intent: PublishIntent, side: SitemapSide, code: CodeReleaseId): Promise<SitemapPlan> {
  try {
    return await planOf(side, code, originOf(intent));
  } catch (error) {
    if (!isRollback(intent) || !(error instanceof PublishError)) throw error;
    return { none: 'off', why: error.message };
  }
}

export function sitemapSteps(core: PublisherCore, options: SitemapStepOptions) {
  const { sideOf, readRules } = sitemapSides(core, options);
  const { storeSitemap, requireStored } = sitemapStore(core, options);

  /** The sitemap of the release `sr` is about to be: its files stored, its field set. */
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
  ): Promise<void> {
    delete intent.sitemap_manifest;
    delete intent.sitemap_off;
    const side = await sideOf(intent, sr.code_release, entries);
    if (side === null) return;
    const plan = await planForRelease(intent, side, sr.code_release);
    sr.sitemap_files = entryOf(side, originOf(intent), plan);
    if (plan.none === 'off') intent.sitemap_off = plan.why;
    else intent.sitemap_manifest = sr.sitemap_files.manifest ?? null;
    const { build } = plan;
    if (build) await timings.phase('sitemap.upload', () => storeSitemap(build, live));
    // Every page names its canonical address, which moved with the origin.
    const before = live.sr.sitemap_files;
    const isMoved = before !== undefined && before.origin !== sr.sitemap_files.origin;
    if (isMoved) required(intent.invalidation, 'invalidation', intent).all_html = true;
  }

  /**
   * Whether live's own content and code would have another sitemap now: its address changed, or was set or removed, or
   * an engine that knows no sitemap made the release. Then an operation that changes nothing else still makes one.
   */
  async function isSitemapStale(intent: PublishIntent, { sr, cr }: LiveState): Promise<boolean> {
    const side = await sideOf(intent, sr.code_release, cr.entries);
    if (side === null) return false;
    const files = sr.sitemap_files;
    if (files === undefined || files.origin !== originOf(intent)) return true;
    const plan = await planOf(side, sr.code_release, files.origin);
    return canonicalJson(entryOf(side, files.origin, plan)) !== canonicalJson(files);
  }

  /** Right before a reference is written: what the release needs for its sitemap is in the store, and whole. */
  async function requireSitemap({ sitemap_manifest: manifest }: PublishIntent, code: CodeReleaseId): Promise<void> {
    if (manifest === undefined) return;
    const { access } = await readRules(code);
    if (access.state === 'unreadable') throw unusableRules(code, access.problem);
    if (manifest !== null) await requireStored(manifest);
  }

  return { releaseSitemap, isSitemapStale, requireSitemap };
}
