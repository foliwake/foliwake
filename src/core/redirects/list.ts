import { z } from 'zod';
import { type CodeFacts, readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { coverageFor } from './coverage.js';
import { visibility } from './access.js';
import { paged, scope, version, visibleRows } from './list-cache.js';
import { paging, totals, windowOf } from './page.js';
import { head, inspection } from './read.js';
import { changeSchema, differences, rowOf, rowSchema, showChange } from './rows.js';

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
  // Rows or changes that the access rules keep out of this list, before any search. Never an address.
  withheld: z.number(),
  ...totals,
});

export const list = procedure
  .input(request)
  .output(result)
  .query(async ({ ctx, input }) => {
    const { site, store, config } = await inspection(ctx, input.site);
    const left = await head(store, 'live');
    const right = await head(store, 'preview');
    const ids = { live: left?.id ?? null, preview: right?.id ?? null };
    const { channel, find = '' } = input;
    const pin = ['list', site.id, channel, ids, find, version(left?.sr), version(right?.sr)];
    const scrub = fieldScrubberFor(site.privateValues);
    const matches = (row: z.output<typeof rowSchema> | undefined) =>
      row && (row.source.includes(find) || row.destination?.includes(find));
    // Refresh permissions and heads on every page. A changed scrubber must never reuse earlier text.
    const key = [scope(ctx, site, config), pin];
    const items = await paged('list', input, key, async () => {
      const live = channel === 'preview' ? null : await left?.load();
      const preview = channel === 'live' ? null : await right?.load();
      const { entry, add } = visibleRows();
      let withheld = 0;
      const facts: CodeFacts[] = [];
      if (live) facts.push(await readCodeFacts(store, live.sr.code_release));
      const sharedCode = channel === 'changes' && live?.sr.code_release === preview?.sr.code_release;
      if (preview && !sharedCode) {
        facts.push(await readCodeFacts(store, preview.sr.code_release));
      }
      const access = visibility(facts);
      const inspect = coverageFor(access, site.privateValues);
      if (channel !== 'changes') {
        const release = channel === 'live' ? live : preview;
        if (!release) return { ...entry, summary: { withheld } };
        const prefix = channel === 'live' ? '' : PREVIEW_PREFIX;
        const table = await readReleaseRedirects(store, prefix, release.sr);
        const inspected = await inspect(table?.rules, release.cr.entries, facts[0], release.sr.content_release);
        for (const rule of inspected.values()) {
          await access.pause();
          if (!(await access.visible(rule))) {
            withheld++;
            continue;
          }
          const row = rowOf(rule, scrub);
          if (matches(row)) add(row);
        }
        return { ...entry, summary: { withheld } };
      }
      const before = live && (await readReleaseRedirects(store, '', live.sr));
      const after = preview && (await readReleaseRedirects(store, PREVIEW_PREFIX, preview.sr));
      const old = await inspect(before?.rules, live?.cr.entries ?? {}, facts[0], live?.sr.content_release ?? '');
      const next = await inspect(
        after?.rules,
        preview?.cr.entries ?? {},
        facts.at(-1)!,
        preview?.sr.content_release ?? '',
      );
      for (const change of differences(old, next)) {
        await access.pause();
        const row = await showChange(change, access, scrub);
        if (row.withheld) withheld++;
        if (matches(row.before) || matches(row.after)) add(row);
      }
      return { ...entry, summary: { withheld } };
    });
    const { page, ...counts } = windowOf(items, input, pin);
    return { ...ids, ...counts, rows: page, withheld: items.summary.withheld };
  });
