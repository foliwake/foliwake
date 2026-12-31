import { z } from 'zod';
import { isPattern, otherSlash, parts } from '@foliwake/release-formats/redirects';
import type { Problem } from '../../redirects/rows.js';
import { visibility } from './access.js';
import { coverage, coverageFor, type Inspected } from './coverage.js';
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
import { scrubberFor } from '../scrub.js';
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
    if (a.code === 'REDIRECT_PREFIX' && b.code !== a.code) return 1;
    if (b.code === 'REDIRECT_PREFIX' && a.code !== b.code) return -1;
    if (key(a) !== key(b)) return key(a) < key(b) ? -1 : 1;
    if (a.at.row !== b.at.row) return a.at.row - b.at.row;
    return a.code === b.code ? 0 : a.code < b.code ? -1 : 1;
  });
}

function prefixNotes(review: RedirectReview, rules: ReadonlyMap<string, Inspected>, pages: Set<string>) {
  const covered = (path: string) => rules.has(path) || review.suppressed.has(path) || pages.has(path);
  const summariesOnly: Problem[] = [];
  const summaries = new Map<Problem['at'], z.output<typeof coverage>>();
  for (const { source, destination, at, coverage } of rules.values()) {
    if (!coverage) continue;
    summaries.set(at, coverage);
    const folder = source.slice(0, source.indexOf('/*')) || '/';
    const base = covered(folder) || covered(otherSlash(folder)) ? '' : ' Add an exact row for the folder if needed.';
    const empty = destination && isPattern(parts(destination).path) && !coverage.pages;
    if (coverage.pagesAtLeast) {
      const fix = `At least ${coverage.pages} pages matched. Checked ${coverage.candidatesChecked} candidates.`;
      review.notes.push({ code: 'REDIRECT_PREFIX_PARTIAL', at, column: 'Source', fix: fix + base });
    } else if (empty) {
      const fix = 'No public page matched. Check the final folder.' + base;
      review.notes.push({ code: 'REDIRECT_PREFIX_EMPTY', at, column: 'Source', fix });
    } else {
      const fix = 'Test old addresses against the final pages.' + base;
      summariesOnly.push({ code: 'REDIRECT_PREFIX', at, column: 'Source', fix });
    }
    if (coverage.pagesStaying) {
      const fix = 'Existing pages keep their addresses until removed or moved.';
      review.notes.push({ code: 'REDIRECT_PREFIX_PAGES_STAY', at, column: 'Source', fix });
    }
  }
  review.notes.push(...summariesOnly);
  return summaries;
}

export const check = procedure
  .input(channel.extend(paging))
  .output(result)
  .query(async ({ ctx, input }) => {
    const { config, store, site, release, fragments, facts } = await pinned(ctx, input);
    const pages = new Set(Object.keys(release.cr.entries));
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
    const inspect = coverageFor(visibility([facts]), site.privateValues);
    const inspected = await inspect(rules, release.cr.entries, facts, release.sr.content_release);
    const summaries = prefixNotes(review, inspected, pages);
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
