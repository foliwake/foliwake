// The sitemap of site.yaml in the operations that make a site release for live: built from the final pair of content
// and code each time, never copied, also by a rollback and after a rebase. So it never lists a page that a stranger
// cannot open by the rules of the same release; what an emergency restriction closes is the delivery's to keep out. A
// site without the line has no field, and pays one read of the settings in a full rollback.
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

import * as timings from '../observability/timings.js';
import { storeErrorOf } from '../store/failure-text.js';
import type { Digest } from '../shared/canonical.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentReleaseRecord, SiteReleaseRecord } from './records.js';
import { type SitemapPlan, type SitemapSide, planSitemap } from './sitemap-build.js';
import { purgeSitemap } from './sitemap-purge.js';
import { originOf, previewSitemap, reportOf, unusableRules } from './sitemap-report.js';
import { type SideSteps, sitemapSides } from './sitemap-sides.js';
import { type SitemapStoreSteps, sitemapStore } from './sitemap-store.js';
import { storeFailure } from './told-failure.js';

export type SitemapStepOptions = SideSteps & SitemapStoreSteps;

/** What the site release says: always the live address, and the files or why there are none. */
function entryOf({ setting }: SitemapSide, origin: string | null, { build, none }: SitemapPlan): SitemapFilesEntry {
  return build?.entry ?? { origin, target: setting.target, parts: 0, urls: 0, none };
}

const isRollback = ({ kind }: PublishIntent): boolean => kind === 'rollback_full' || kind === 'rollback_code';

/**
 * Why a rollback is built without a sitemap: it repairs a site, so a sitemap that cannot be planned or stored never
 * stops it. Null: the failure stops the operation, as it does every other one.
 */
function leftOutBy(error: unknown, intent: PublishIntent): string | null {
  if (!isRollback(intent)) return null;
  if (error instanceof PublishError) return error.message;
  return storeErrorOf(error) === null ? null : storeFailure(error);
}

/**
 * Whether an operation that changes nothing else still makes a release, as the record of live tells it: its files are
 * for another live address, or a rollback went without them. Not asked by a rollback to what is live.
 */
export function isSitemapDue(intent: PublishIntent, { sitemap_files: files }: SiteReleaseRecord): boolean {
  return files !== undefined && (files.origin !== originOf(intent) || files.none === 'off');
}

/** Every page names its canonical address: all are refreshed when it moved, or when nobody knows what it was. */
function refreshMovedPages(intent: PublishIntent, before: SiteReleaseRecord, after: SiteReleaseRecord): void {
  const known = before.sitemap_files;
  if (known !== undefined && known.origin === after.sitemap_files?.origin) return;
  required(intent.invalidation, 'invalidation', intent).all_html = true;
}

export function sitemapSteps(core: PublisherCore, options: SitemapStepOptions) {
  const { sitemapOf } = options;
  const sides = sitemapSides(core, options);
  const { sideOf, readRules } = sides;
  const { storeSitemap, requireStored } = sitemapStore(core, options);

  /** Builds the files of a pair, stores them, and says so. */
  async function storedPlan(
    intent: PublishIntent,
    side: SitemapSide,
    origin: string | null,
    live: LiveState,
  ): Promise<SitemapFilesEntry> {
    const plan = await timings.phase('sitemap.build', async () => planSitemap(side, origin));
    const { build } = plan;
    if (build) await timings.phase('sitemap.upload', () => storeSitemap(build, live));
    const entry = entryOf(side, origin, plan);
    intent.sitemap_report = reportOf(entry, plan);
    return entry;
  }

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
    delete intent.sitemap_report;
    const setting = await sitemapOf(sr.code_release);
    if (setting === null) return;
    // The rules are code: a listed file that is lost or damaged is no reason to go on without a sitemap.
    const side = await sideOf(intent, setting, sr.code_release, entries);
    if (side.access.state === 'unreadable') throw unusableRules(sr.code_release, side.access.problem);
    const origin = originOf(intent);
    try {
      sr.sitemap_files = await storedPlan(intent, side, origin, live);
    } catch (error) {
      const why = leftOutBy(error, intent);
      if (why === null) throw error;
      sr.sitemap_files = { origin, target: setting.target, parts: 0, urls: 0, none: 'off' };
      intent.sitemap_report = { target: setting.target, urls: 0, none: 'off', why };
    }
    intent.sitemap_manifest = sr.sitemap_files.manifest ?? null;
    refreshMovedPages(intent, live.sr, sr);
  }

  async function requireWhole(manifest: Digest | null, code: CodeReleaseId): Promise<void> {
    const { access } = await readRules(code);
    if (access.state === 'unreadable') throw unusableRules(code, access.problem);
    if (manifest !== null) await requireStored(manifest);
  }

  /**
   * Right before a reference is written, also by recovery: the listed rules of code that asks for a sitemap, and what
   * the prepared release names of one, are in the store, and whole. A release that goes without is checked too. Else
   * the operation fails, a rollback too: started again, it is built from what is there then.
   */
  async function requireSitemap({ sitemap_manifest: manifest }: PublishIntent, code: CodeReleaseId): Promise<void> {
    if (manifest === undefined) return;
    await timings.phase('sitemap.check', () => requireWhole(manifest, code));
  }

  return { releaseSitemap, requireSitemap, ...previewSitemap(options, sides) };
}
