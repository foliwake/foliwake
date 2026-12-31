// The sitemap of site.yaml in the operations that make a site release for live: built from the final pair of content
// and code each time, never copied, also by a rollback and after a rebase. So it never lists a page that a stranger
// cannot open by the rules of the same release; what an emergency restriction closes is the delivery's to keep out. A
// site without the line has no field, and pays one read of the settings in a full rollback.
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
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
import { type SideSteps, sitemapSides } from './sitemap-sides.js';
import { type SitemapStoreSteps, sitemapStore } from './sitemap-store.js';
import { storeFailure } from './told-failure.js';

export type SitemapStepOptions = SideSteps & SitemapStoreSteps;

interface Pair {
  code: CodeReleaseId;
  entries: ContentReleaseRecord['entries'];
}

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

/** Only the sitemap of a rollback failed: its release goes live without one. Never thrown at another operation. */
export class SitemapLeftOut extends PublishError {
  constructor(why: string) {
    super('PUBLISH_INDEX_INVALID', why);
  }
}

/**
 * What a failure of the sitemap means for the operation, in this one place. A rollback repairs a site, so it goes on
 * without a sitemap; every other operation fails as it would (null).
 */
function leftOutBy(error: unknown, intent: PublishIntent): SitemapLeftOut | null {
  if (!isRollback(intent)) return null;
  if (error instanceof PublishError) return new SitemapLeftOut(error.message);
  return storeErrorOf(error) === null ? null : new SitemapLeftOut(storeFailure(error));
}

/** The release `sr` has no files, and the result says why. */
export function leaveOutSitemap(intent: PublishIntent, sr: SiteReleaseRecord, target: string, why: string): void {
  sr.sitemap_files = { origin: originOf(intent), target, parts: 0, urls: 0, none: 'off' };
  intent.sitemap_off = why;
  delete intent.sitemap_manifest;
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
  const { sideOf, readRules } = sitemapSides(core, options);
  const { storeSitemap, requireStored } = sitemapStore(core, options);

  /** Builds the files of a pair and stores them. */
  async function storedPlan(
    intent: PublishIntent,
    setting: SitemapSetting,
    { code, entries }: Pair,
    live: LiveState,
  ): Promise<SitemapFilesEntry> {
    const side = await sideOf(intent, setting, code, entries);
    const plan = await planOf(side, code, originOf(intent));
    const { build } = plan;
    if (build) await timings.phase('sitemap.upload', () => storeSitemap(build, live));
    return entryOf(side, originOf(intent), plan);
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
    delete intent.sitemap_off;
    const setting = await sitemapOf(sr.code_release);
    if (setting === null) return;
    try {
      sr.sitemap_files = await storedPlan(intent, setting, { code: sr.code_release, entries }, live);
      intent.sitemap_manifest = sr.sitemap_files.manifest ?? null;
    } catch (error) {
      const leftOut = leftOutBy(error, intent);
      if (leftOut === null) throw error;
      leaveOutSitemap(intent, sr, setting.target, leftOut.message);
    }
    refreshMovedPages(intent, live.sr, sr);
  }

  async function requireWhole(manifest: Digest | null, code: CodeReleaseId): Promise<void> {
    const { access } = await readRules(code);
    if (access.state === 'unreadable') throw unusableRules(code, access.problem);
    if (manifest !== null) await requireStored(manifest);
  }

  /**
   * Right before a reference is written: what the release needs for its sitemap is in the store, and whole. A rollback
   * gets back why its release has to be replaced by one without; every other operation is refused.
   */
  async function sitemapProblem(intent: PublishIntent, code: CodeReleaseId): Promise<SitemapLeftOut | null> {
    const { sitemap_manifest: manifest } = intent;
    if (manifest === undefined) return null;
    try {
      await timings.phase('sitemap.check', () => requireWhole(manifest, code));
      return null;
    } catch (error) {
      const leftOut = leftOutBy(error, intent);
      if (leftOut === null) throw error;
      return leftOut;
    }
  }

  return { releaseSitemap, sitemapProblem };
}
