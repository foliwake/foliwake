import { z } from 'zod';
import { type CodeFacts, readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { paging, totals, windowOf } from './page.js';
import { head, inspection } from './read.js';
import { changeSchema, differences, rowOf, rowSchema, showChange, visible } from './rows.js';

const request = z.strictObject({
  site: siteId,
  channel: z.enum(['preview', 'live', 'changes']),
  find: z.string().max(1000).optional(),
  ...paging,
});
const result = z.object({
  live: siteReleaseId.nullable(),
  preview: siteReleaseId.nullable(),
  rows: z.array(z.union([rowSchema, changeSchema])),
  ...totals,
});

export const list = procedure
  .input(request)
  .output(result)
  .query(async ({ ctx, input }) => {
    const { site, store } = await inspection(ctx, input.site);
    const live = await head(store, 'live');
    const preview = await head(store, 'preview');
    const ids = { live: live?.id ?? null, preview: preview?.id ?? null };
    const { channel, find = '' } = input;
    const pin = ['list', site.id, channel, ids, find];
    const scrub = fieldScrubberFor(site.privateValues);
    const matches = (row: z.output<typeof rowSchema> | undefined) =>
      row && (row.source.includes(find) || row.destination?.includes(find));
    async function rows() {
      if (channel !== 'changes') {
        const release = channel === 'live' ? live : preview;
        if (!release) return [];
        const facts = await readCodeFacts(store, release.sr.code_release);
        const prefix = channel === 'live' ? '' : PREVIEW_PREFIX;
        const table = await readReleaseRedirects(store, prefix, release.sr);
        return [...(table?.rules.values() ?? [])]
          .filter((rule) => visible(facts, rule))
          .map((rule) => rowOf(rule, scrub))
          .filter(matches);
      }
      const facts: CodeFacts[] = [];
      if (live) facts.push(await readCodeFacts(store, live.sr.code_release));
      if (preview) facts.push(await readCodeFacts(store, preview.sr.code_release));
      const before = live && (await readReleaseRedirects(store, '', live.sr));
      const after = preview && (await readReleaseRedirects(store, PREVIEW_PREFIX, preview.sr));
      return differences(before?.rules ?? new Map(), after?.rules ?? new Map())
        .map((change) => showChange(change, facts, scrub))
        .filter((row) => matches(row.before) || matches(row.after));
    }
    const items: z.output<typeof result>['rows'] = await rows();
    const { page, ...counts } = windowOf(items, input, pin);
    return { ...ids, ...counts, rows: page };
  });
