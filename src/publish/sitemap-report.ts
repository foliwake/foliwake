// What an operation says of the sitemap: how many addresses it has, or why there is none; and for a preview, what would
// change if exactly that went live.
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
import type { SitemapFilesEntry, SitemapNone } from '@foliwake/versioned-repository/foliwake-records';

import * as timings from '../observability/timings.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { LiveSitemapStatus } from './publisher-types.js';
import type { CodeReleaseId, ContentReleaseRecord, SiteReleaseRecord } from './records.js';
import { type SitemapPlan, type SitemapSide, listedPaths, planSitemap } from './sitemap-build.js';
import type { SideSteps, sitemapSides } from './sitemap-sides.js';
import { StoreError } from '../store/errors.js';

export const originOf = (intent: PublishIntent): string | null => intent.live_origin ?? null;

export function unusableRules(code: CodeReleaseId, problem: string): PublishError {
  return new PublishError('PUBLISH_INDEX_INVALID', `Code release ${code}: ${problem}; no sitemap can go with it.`);
}

function planOf(side: SitemapSide, code: CodeReleaseId, origin: string | null): Promise<SitemapPlan> {
  if (side.access.state === 'unreadable') throw unusableRules(code, side.access.problem);
  return timings.phase('sitemap.build', async () => planSitemap(side, origin));
}

/** What an operation answers of the sitemap (`PublishResult.sitemap`). */
export interface SitemapReport {
  target: string;
  urls: number;
  /** Why there is none, as a code and in words; null: there is one. */
  none: SitemapNone | null;
  why: string | null;
  /** A preview: how many addresses would come and go if exactly this went live. */
  changes?: { added: number; removed: number };
}

export const reportOf = (
  { target, urls }: Pick<SitemapFilesEntry, 'target' | 'urls'>,
  plan: SitemapPlan,
): SitemapReport => ({
  target,
  urls,
  none: plan.none ?? null,
  why: plan.build ? null : plan.why,
});

/**
 * The sitemap of live as it is now, or why nobody sees one: what the release recorded, under the address the site has
 * now. The one place where a reason is derived; null: the code does not ask for a sitemap.
 */
export function sitemapStatusOf(
  { sitemap_files: files }: Pick<SiteReleaseRecord, 'sitemap_files'>,
  liveOrigin: string | null,
): LiveSitemapStatus | null {
  if (!files) return null;
  const { target, origin } = files;
  if (liveOrigin === null) return { target, urls: 0, none: 'no-address' };
  if (origin !== liveOrigin) return { target, urls: 0, none: 'address-changed' };
  return { target, urls: files.urls, none: files.none ?? null };
}

function changesOf(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const [old, now] = [new Set(before), new Set(after)];
  const missingIn = (paths: readonly string[], set: ReadonlySet<string>) => paths.filter((path) => !set.has(path));
  return { added: missingIn(after, old).length, removed: missingIn(before, now).length };
}

/** Damage of what is stored, which stays until somebody acts; not a store that cannot answer now. */
const isDamage = (error: unknown): boolean =>
  error instanceof PublishError || (error instanceof StoreError && error.kind === 'integrity');

export interface PreviewPair {
  code: CodeReleaseId;
  entries: ContentReleaseRecord['entries'];
  setting: SitemapSetting;
}

export function previewSitemap({ sitemapOf }: SideSteps, { sideOf }: ReturnType<typeof sitemapSides>) {
  /** The pages live shows in its sitemap now; null: not known, because the code of live is damaged. */
  async function shownPaths(intent: PublishIntent, { sr, cr }: Pick<LiveState, 'sr' | 'cr'>): Promise<string[] | null> {
    const files = sr.sitemap_files;
    // Files made for another address than the site has now are not shown to anybody.
    if (files?.manifest === undefined || files.origin !== originOf(intent)) return [];
    try {
      const setting = await sitemapOf(sr.code_release);
      if (setting === null) return [];
      const side = await sideOf(intent, setting, sr.code_release, cr.entries);
      return side.access.state === 'unreadable' ? null : listedPaths(side);
    } catch (error) {
      if (isDamage(error)) return null;
      throw error;
    }
  }

  /** What the sitemap would be if exactly this preview went live. Nothing is stored. */
  async function reportPreviewSitemap(
    intent: PublishIntent,
    { code, entries, setting }: PreviewPair,
    live: Pick<LiveState, 'sr' | 'cr'>,
  ): Promise<void> {
    const plan = await planOf(await sideOf(intent, setting, code, entries), code, originOf(intent));
    const after = plan.build?.paths ?? [];
    const report = reportOf({ target: setting.target, urls: after.length }, plan);
    const shown = await shownPaths(intent, live);
    intent.sitemap_report = shown === null ? report : { ...report, changes: changesOf(shown, after) };
  }

  return { reportPreviewSitemap };
}
