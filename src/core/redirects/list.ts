import { z } from 'zod';
import { type CodeFacts, readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { coverageFor } from './coverage.js';
import { visibility } from './access.js';
import { listCache, visibleRows } from './list-cache.js';
import { fingerprint, paging, totals, windowOf } from './page.js';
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
  ...totals,
});

// Keep a typical 100,000-row result through its continuation requests.
const cached = listCache(64 * 1024 * 1024);
type Head = Awaited<ReturnType<typeof head>>;

function version(release: Head) {
  return release && [release.sr.code_release, release.sr.content_release, release.sr.redirects?.digest];
}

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
    // Refresh permissions and heads on every page. A changed scrubber must never reuse earlier text.
    const key = fingerprint([pin, version(live), version(preview), site.privateValues]);
    const items = await cached(key, async () => {
      const { entry, add } = visibleRows();
      const facts: CodeFacts[] = [];
      if (live && channel !== 'preview') facts.push(await readCodeFacts(store, live.sr.code_release));
      const sharedCode = channel === 'changes' && live?.sr.code_release === preview?.sr.code_release;
      if (preview && channel !== 'live' && !sharedCode) {
        facts.push(await readCodeFacts(store, preview.sr.code_release));
      }
      const access = visibility(facts);
      const inspect = coverageFor(access, site.privateValues);
      if (channel !== 'changes') {
        const release = channel === 'live' ? live : preview;
        if (!release) return entry;
        const prefix = channel === 'live' ? '' : PREVIEW_PREFIX;
        const table = await readReleaseRedirects(store, prefix, release.sr);
        const inspected = await inspect(table?.rules, release.cr.entries, facts[0], release.sr.content_release);
        for (const rule of inspected.values()) {
          await access.pause();
          if (!(await access.visible(rule))) continue;
          const row = rowOf(rule, scrub);
          if (matches(row)) add(row);
        }
        return entry;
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
        if (matches(row.before) || matches(row.after)) add(row);
      }
      return entry;
    });
    const { page, ...counts } = windowOf(items, input, pin);
    return { ...ids, ...counts, rows: page };
  });
