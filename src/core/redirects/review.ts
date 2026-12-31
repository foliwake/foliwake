import { existsSync } from 'node:fs';
import { z } from 'zod';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { type ChannelRelease, pagesById } from '../../operations/preview-changes.js';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { PublishError } from '../../publish/errors.js';
import { metaQueries, previewReads, statementCache } from '../../publish/db-intents.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { occupiedRows, restoreTable } from '../../publish/redirect-occupied.js';
import { confirmation, recordedOmissions, reviewedBase, reviewKey } from '../../publish/redirect-review.js';
import { type PagePaths, recheckRedirects } from '../../redirects/compile.js';
import { readReleaseRedirects, REDIRECT_REPAIR } from '../../redirects/object.js';
import type { Store } from '../../store/types.js';
import { CoreFailure, refusal, toCoreFailure } from '../errors.js';
import { pageIdSchema } from '../pages/schemas.js';
import { position, safePosition } from '../redirect-report.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor, type Scrub } from '../scrub.js';
import { procedure } from '../trpc.js';
import { fingerprint, paging, totals, windowOf } from './page.js';
import { head, inspection } from './read.js';
import { coverageFor } from './coverage.js';
import { visibility } from './access.js';
import { changeSchema, differences, type Rules, showChange } from './rows.js';

const request = z
  .strictObject({
    site: siteId,
    expect: z.strictObject({ live: siteReleaseId, preview: siteReleaseId }),
    pages: z.array(pageIdSchema),
    unpublish: z.boolean().optional(),
    ...paging,
  })
  .refine(({ pages, unpublish }) => !unpublish || pages.length > 0);

const omitted = z.object({ change: z.literal('omitted'), at: position, code: z.string() });
const reviewedChange = changeSchema.extend({ removedIfPagesOnly: z.literal(true).optional() });
const result = z.object({
  live: siteReleaseId,
  preview: siteReleaseId,
  redirectReview: z.string(),
  omitted: z.number(),
  rows: z.array(z.union([reviewedChange, omitted])),
  ...totals,
});

async function evidence(dbPath: string, id: string, unpublish: boolean) {
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sql = statementCache(db);
    const recorded = previewReads(sql).committedPreview(id);
    const meta = metaQueries(sql);
    if (!recorded) return null;
    const waiting = unpublish ? occupiedRows(meta, recorded.redirect_occupied_digest) : [];
    return { recorded, prior: recordedOmissions(meta, recorded), waiting };
  } finally {
    db.close();
  }
}

type Request = z.output<typeof request>;

async function reviewed(dbPath: string, input: Request, live: ChannelRelease, preview: ChannelRelease, scrub: Scrub) {
  try {
    const saved = await evidence(dbPath, preview.id, !!input.unpublish);
    if (!saved) throw refusal('REDIRECT_PREVIEW_UNKNOWN', 'refused', 'Preview the redirect table again.');
    const { recorded, prior, waiting } = saved;
    const report = recorded.redirect_report;
    if (report && !report.accepted && report.message) {
      throw refusal('PUBLISH_BAD_REQUEST', 'refused', scrub(report.message));
    }
    const choice = { site: input.site, ...input.expect, pages: input.pages, unpublish: !!input.unpublish };
    reviewedBase(recorded, preview.sr, live.sr);
    return { prior, waiting, key: reviewKey(choice, preview.sr, recorded, prior) };
  } catch (error) {
    if (!(error instanceof PublishError)) throw error;
    if (error.code === 'PUBLISH_CONFLICT') {
      throw refusal(error.code, 'conflict', 'Live redirects changed. Preview the redirect table again.');
    }
    const advice = 'Preview the redirect table again on the current code to record all omissions.';
    throw refusal(error.code, 'refused', advice);
  }
}

async function reviewTable(store: Store, channel: 'live' | 'preview', release: ChannelRelease) {
  try {
    return await readReleaseRedirects(store, channel === 'live' ? '' : PREVIEW_PREFIX, release.sr);
  } catch (error) {
    const { coreError } = toCoreFailure(error);
    if (coreError.code !== 'PUBLISH_REDIRECTS_INVALID' && coreError.code !== 'STORE_INTEGRITY') throw error;
    const reason = `The ${channel} redirect table is missing or damaged. `;
    const restore = channel === 'live' ? 'Restore the live table from backup to compare it. ' : '';
    throw new CoreFailure({ ...coreError, message: reason + restore + REDIRECT_REPAIR }, error);
  }
}

// A retained live rule can still lose its destination or have its source taken by a page.
function retainedSources(current: Rules | undefined, paths: PagePaths) {
  if (!current) return new Set<string>();
  const retained = recheckRedirects(current.values(), paths);
  return new Set(retained.rules.map((rule) => rule.source));
}

// Remove every old spelling first, so moving two pages can exchange their paths.
function composed(live: ChannelRelease, preview: ChannelRelease, input: z.output<typeof request>) {
  const entries = { ...live.cr.entries };
  const before = pagesById(live);
  const after = pagesById(preview);
  const ids = new Set(input.pages);
  for (const id of ids) {
    const old = before.get(id);
    if (input.unpublish ? !old : !after.has(id)) {
      throw refusal('REDIRECT_PAGE_UNKNOWN', 'invalid', 'A selected page is missing from the requested release.');
    }
    if (old) delete entries[old.path];
  }
  if (!input.unpublish) {
    for (const id of ids) {
      const { path, entry } = after.get(id)!;
      if (entries[path]) throw refusal('PUBLISH_PATH_TAKEN', 'conflict', 'A selected address is already taken.');
      entries[path] = entry;
    }
  }
  return entries;
}

export const review = procedure
  .input(request)
  .output(result)
  .mutation(async ({ ctx, input }) => {
    const { config, store, site } = await inspection(ctx, input.site);
    const live = await head(store, 'live');
    const preview = await head(store, 'preview');
    if (live?.id !== input.expect.live || preview?.id !== input.expect.preview) {
      throw refusal('REDIRECT_REVIEW_STALE', 'conflict', 'The releases changed. Compare them again.');
    }
    const scrub = fieldScrubberFor(site.privateValues);
    const { key, prior, waiting } = await reviewed(config.dbPath, input, live, preview, scrub);
    const entries = composed(live, preview, input);
    const facts = await readCodeFacts(store, live.sr.code_release);
    const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(facts.chrome, entries) };
    const current = await reviewTable(store, 'live', live);
    const table = await reviewTable(store, 'preview', preview);
    const rules = table?.rules.values() ?? [];
    const restored = restoreTable(rules, waiting, live.cr.entries, input.pages, paths, table?.rules.suppressed);
    if (restored && !restored.build) {
      const fix = restored.review.errors[0].fix;
      throw refusal('PUBLISH_BAD_REQUEST', 'refused', 'The table cannot replace these pages. ' + fix);
    }
    const checked = restored?.review ?? recheckRedirects(rules, paths, table?.rules.suppressed);
    const next = new Map(checked.rules.map((rule) => [rule.source, rule]));
    const access = visibility([facts]);
    const selected = Object.assign(next, { suppressed: checked.suppressed });
    const inspect = coverageFor(access, site.privateValues);
    const content = fingerprint([live.sr.content_release, preview.sr.content_release, key]);
    const before = await inspect(current?.rules, live.cr.entries, facts, live.sr.content_release);
    const after = await inspect(selected, entries, facts, content);
    const changes = differences(before, after);
    const retained = input.pages.length ? retainedSources(current?.rules, paths) : null;
    const redirectReview = confirmation(key, checked.omitted, restored?.build?.manifest.digest);
    const remaining = restored ? prior.filter(restored.remains) : prior;
    const omissions = [...remaining, ...checked.omitted];
    const items = [...omissions.map(({ at, code }) => ({ change: 'omitted' as const, at, code })), ...changes];
    const { page, ...counts } = windowOf(items, input, ['review', redirectReview]);
    const rows = [];
    for (const row of page) {
      if (row.change === 'omitted') {
        rows.push({ ...row, at: safePosition(row.at, scrub) });
        continue;
      }
      const change = await showChange(row, access, scrub);
      const removed = retained && row.before && !retained.has(row.before.source);
      rows.push(removed ? { ...change, removedIfPagesOnly: true as const } : change);
    }
    return { ...input.expect, redirectReview, rows, omitted: omissions.length, ...counts };
  });
