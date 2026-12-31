import { existsSync } from 'node:fs';
import { z } from 'zod';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { type ChannelRelease, pagesById } from '../../operations/preview-changes.js';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { previewReads, statementCache } from '../../publish/db-intents.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { confirmation, recordedOmissions, reviewedBase, reviewKey } from '../../publish/redirect-review.js';
import { recheckRedirects } from '../../redirects/compile.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import { refusal } from '../errors.js';
import { pageIdSchema } from '../pages/schemas.js';
import { position, safePosition } from '../redirect-report.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { paging, totals, windowOf } from './page.js';
import { head, inspection } from './read.js';
import { changeSchema, differences, showChange } from './rows.js';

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
const result = z.object({
  live: siteReleaseId,
  preview: siteReleaseId,
  redirectReview: z.string(),
  omitted: z.number(),
  rows: z.array(z.union([changeSchema, omitted])),
  ...totals,
});

async function evidence(dbPath: string, id: string) {
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return previewReads(statementCache(db)).committedPreview(id);
  } finally {
    db.close();
  }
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
    const recorded = await evidence(config.dbPath, preview.id);
    if (!recorded) throw refusal('REDIRECT_PREVIEW_UNKNOWN', 'refused', 'Preview the redirect table again.');
    reviewedBase(recorded, preview.sr, live.sr);
    const entries = composed(live, preview, input);
    const facts = await readCodeFacts(store, live.sr.code_release);
    const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(facts.chrome, entries) };
    const current = await readReleaseRedirects(store, '', live.sr);
    const table = await readReleaseRedirects(store, PREVIEW_PREFIX, preview.sr);
    const checked = recheckRedirects(table?.rules.values() ?? [], paths);
    const next = new Map(checked.rules.map((rule) => [rule.source, rule]));
    const changes = differences(current?.rules ?? new Map(), next);
    const choice = { site: site.id, ...input.expect, pages: input.pages, unpublish: !!input.unpublish };
    const key = reviewKey(choice, preview.sr, recorded);
    const redirectReview = confirmation(key, checked.omitted);
    const omissions = [...recordedOmissions(recorded), ...checked.omitted];
    const scrub = fieldScrubberFor(site.privateValues);
    const items = [...omissions.map(({ at, code }) => ({ change: 'omitted' as const, at, code })), ...changes];
    const { page, ...counts } = windowOf(items, input, ['review', redirectReview]);
    const rows = page.map((row) => {
      if (row.change !== 'omitted') return showChange(row, [facts], scrub);
      return { ...row, at: safePosition(row.at, scrub) };
    });
    return { ...input.expect, redirectReview, rows, omitted: omissions.length, ...counts };
  });
