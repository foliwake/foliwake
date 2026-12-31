// What an operation says of the sitemap: how many addresses it has, or why there is none; and for a preview, what would
// change if exactly that went live.
import type { SitemapFilesEntry, SitemapNone } from '@foliwake/versioned-repository/foliwake-records';

import * as timings from '../observability/timings.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { CodeReleaseId } from './records.js';
import { type SitemapPlan, type SitemapSide, listedPaths, planSitemap } from './sitemap-build.js';
import type { Pair, sitemapSides } from './sitemap-sides.js';

export const originOf = (intent: PublishIntent): string | null => intent.live_origin ?? null;

export function planOf(side: SitemapSide, code: CodeReleaseId, origin: string | null): Promise<SitemapPlan> {
  if (side.access.state === 'unreadable') {
    const message = `Code release ${code}: ${side.access.problem}; no sitemap can be built from it.`;
    throw new PublishError('PUBLISH_INDEX_INVALID', message);
  }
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

function changesOf(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const [old, now] = [new Set(before), new Set(after)];
  const missingIn = (paths: readonly string[], set: ReadonlySet<string>) => paths.filter((path) => !set.has(path));
  return { added: missingIn(after, old).length, removed: missingIn(before, now).length };
}

export function previewSitemap({ sideOf, liveSitemapOf }: ReturnType<typeof sitemapSides>) {
  /** What the sitemap would be if exactly this preview went live. Nothing is stored. */
  async function reportPreviewSitemap(intent: PublishIntent, pair: Pair, live: Pick<LiveState, 'srId' | 'sr' | 'cr'>) {
    delete intent.sitemap_report;
    const side = await sideOf(pair);
    if (side === null) return;
    const origin = originOf(intent);
    const plan = await planOf(side, pair.code, origin);
    const now = await liveSitemapOf(live, origin);
    const shown = now?.sitemap ? listedPaths(now.sitemap) : [];
    const after = plan.build?.paths ?? [];
    const report = reportOf({ target: side.setting.target, urls: after.length }, plan);
    // What live shows is not known when its code is damaged.
    intent.sitemap_report = now === null ? report : { ...report, changes: changesOf(shown, after) };
  }

  return { reportPreviewSitemap };
}
