import { z } from 'zod';
import { isPattern, parts } from '@foliwake/release-formats/redirects';
import type { Problem } from '../../redirects/rows.js';
import { visibility } from './access.js';
import { coverage, inspectRules, type Inspected } from './coverage.js';
import { siteReading } from '../../collections/reading.js';
import { siteTables } from '../../collections/table-source.js';
import { readSourceInputs } from '../../operations/source-inputs.js';
import { readCodeSiteConfig } from '../../publish/code-artifact.js';
import { redirectReport } from '../../publish/redirect-steps.js';
import { compileRedirects, type RedirectReview } from '../../redirects/compile.js';
import { buildRedirectObject } from '../../redirects/object.js';
import { readRedirects } from '../../redirects/read.js';
import { redirectReportSchema, safeProblem, safeReport } from '../redirect-report.js';
import { siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor, scrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { fingerprint, paging, totals, windowOf } from './page.js';
import { channel, pinned } from './read.js';

const stages = ['input', 'duplicates', 'chains', 'targets', 'object'] as const;
const problem = redirectReportSchema.shape.examples.element.extend({
  kind: z.enum(['error', 'omitted', 'note']),
  coverage: coverage.optional(),
});
const result = redirectReportSchema.extend({
  release: siteReleaseId,
  configured: z.boolean(),
  fingerprint: z.string(),
  skipped: z.array(z.object({ stage: z.enum(stages), reason: z.string() })),
  problems: z.array(problem),
  ...totals,
});

function skipped(review: RedirectReview, inputFailed: boolean, configured: boolean) {
  const from = (index: number, reason: string) => stages.slice(index).map((stage) => ({ stage, reason }));
  if (!configured) return from(0, 'This release has no redirect sources.');
  if (inputFailed) return from(1, 'The table could not be read or a row was invalid.');
  if (review.errors.some((e) => e.code === 'REDIRECT_DUPLICATE')) return from(2, 'Sources must be unique.');
  if (review.errors.some((e) => e.code === 'REDIRECT_PREFIX_LIMIT')) return from(2, 'Too many prefix rules.');
  if (!review.accepted) return from(3, 'A chain could not be resolved.');
  return [];
}

function ordered(review: RedirectReview) {
  const rows = [
    ...review.errors.map((item) => ({ ...item, kind: 'error' as const })),
    ...review.omitted.map((item) => ({ ...item, kind: 'omitted' as const })),
    ...review.notes.map((item) => ({ ...item, kind: 'note' as const })),
  ];
  const rank = { error: 0, omitted: 1, note: 2 };
  const key = ({ at }: (typeof rows)[number]) => JSON.stringify([at.source, at.path, at.tab]);
  return rows.sort((a, b) => {
    if (a.kind !== b.kind) return rank[a.kind] - rank[b.kind];
    if (key(a) !== key(b)) return key(a) < key(b) ? -1 : 1;
    if (a.at.row !== b.at.row) return a.at.row - b.at.row;
    return a.code === b.code ? 0 : a.code < b.code ? -1 : 1;
  });
}

function prefixNotes(review: RedirectReview, rules: ReadonlyMap<string, Inspected>) {
  const summaries = new Map<Problem['at'], z.output<typeof coverage>>();
  for (const { source, destination, at, coverage } of rules.values()) {
    if (!coverage) continue;
    summaries.set(at, coverage);
    const empty = destination && isPattern(parts(destination).path) && !coverage.pages;
    const code = empty ? 'REDIRECT_PREFIX_EMPTY' : 'REDIRECT_PREFIX';
    const folder = source.slice(0, source.indexOf('/*')) || '/';
    const advice = empty ? 'No public page matched. Check the final folder. ' : '';
    const base = rules.has(folder) ? '' : ' Add an exact row for the folder itself if needed.';
    const fix = advice + 'Test old addresses against the final pages.' + base;
    review.notes.push({ code, at, column: 'Source', fix });
    if (coverage.pagesStaying) {
      const fix = 'Existing pages keep their addresses until removed or moved.';
      review.notes.push({ code: 'REDIRECT_PREFIX_PAGES_STAY', at, column: 'Source', fix });
    }
  }
  return summaries;
}

export const check = procedure
  .input(channel.extend(paging))
  .output(result)
  .query(async ({ ctx, input }) => {
    const { config, store, site, release, pages, fragments, facts } = await pinned(ctx, input);
    const { redirects = [] } = await readCodeSiteConfig(store, release.sr.code_release);
    const configured = redirects.length > 0;
    const snapshots = await readSourceInputs(config);
    // Hash the bytes actually parsed, including invalid cells and files that fail during parsing.
    const files: string[] = [];
    const reading = siteReading(config);
    reading.tables = (pin) => siteTables(config, pin, (digest) => files.push(digest));
    const source = await readRedirects(redirects, reading, snapshots);
    const review = compileRedirects(source, { pages, fragments });
    const missing = skipped(review, source.errors.length > 0, configured);
    if (configured) buildRedirectObject(review);
    const index = new Map(review.rules.map((rule) => [rule.source, rule]));
    const rules = Object.assign(index, { suppressed: review.suppressed });
    const fields = fieldScrubberFor(site.privateValues);
    const inspected = await inspectRules(rules, release.cr.entries, facts, visibility([facts]), fields);
    const summaries = prefixNotes(review, inspected);
    const problems = ordered(review);
    const revision = fingerprint([snapshots, files, problems]);
    const pin = ['check', site.id, input.channel, release.id, revision];
    const { page, ...counts } = windowOf(problems, input, pin);
    const scrub = scrubberFor(site.privateValues);
    const report = redirectReport(review);
    return {
      release: release.id,
      configured,
      fingerprint: revision,
      skipped: missing,
      ...safeReport(report, scrub),
      ...counts,
      problems: page.map((item) => {
        const coverage = summaries.get(item.at);
        return { ...safeProblem(item, scrub), kind: item.kind, ...(coverage ? { coverage } : {}) };
      }),
    };
  });
