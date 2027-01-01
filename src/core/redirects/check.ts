import { z } from 'zod';
import { isPattern, otherSlash, parts } from '@foliwake/release-formats/redirects';
import type { Problem } from '../../redirects/rows.js';
import { timeSlice, visibility } from './access.js';
import { coverage, coverageFor, type Inspected } from './coverage.js';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { siteReading } from '../../collections/reading.js';
import { siteTables } from '../../collections/table-source.js';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { readSourceInputs, type SourceInputs } from '../../operations/source-inputs.js';
import { readCodeSiteConfig } from '../../publish/code-artifact.js';
import { redirectReport } from '../../publish/redirect-steps.js';
import { compileRedirects, type RedirectReview } from '../../redirects/compile.js';
import { buildRedirectObject } from '../../redirects/object.js';
import { nextTurn, readRedirects } from '../../redirects/read.js';
import { refusal } from '../errors.js';
import { redirectReportSchema, safeProblem, safeReport, safeTable, table } from '../redirect-report.js';
import { siteReleaseId } from '../release-ids.js';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import type { CredentialedSite } from '../../sites/config.js';
import { isWorkingFolder } from '../../sources/snapshots.js';
import { workingFileStamp } from '../../sources/working-folder.js';
import type { Store } from '../../store/types.js';
import type { CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { procedure } from '../trpc.js';
import { fingerprint, paging, totals, windowOf } from './page.js';
import { paged, scope, version, visibleRows } from './list-cache.js';
import { channel, head, inspection } from './read.js';

const stages = ['input', 'duplicates', 'chains', 'targets', 'object'] as const;
const problem = redirectReportSchema.shape.examples.element.extend({
  kind: z.enum(['error', 'omitted', 'note']),
  coverage: coverage.optional(),
});
const result = redirectReportSchema.extend({
  release: siteReleaseId,
  configured: z.boolean(),
  tables: z.array(table),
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

interface Checked {
  config: CredentialedSite;
  store: Store;
  site: CoreSite;
  release: NonNullable<Awaited<ReturnType<typeof head>>>;
  redirects: readonly RedirectSource[];
  snapshots: SourceInputs;
}

// The working files and credential values are read here, not again for a following page of the result.
// Each stage holds the process for a large table, so other requests get a turn between the stages.
async function inspect({ config, store, site, release: selected, redirects, snapshots }: Checked) {
  const release = await selected.load();
  const facts = await readCodeFacts(store, release.sr.code_release);
  const fragments = fragmentPaths(facts.chrome, release.cr.entries);
  const pages = new Set(Object.keys(release.cr.entries));
  const configured = redirects.length > 0;
  // Hash the bytes actually parsed, including invalid cells and files that fail during parsing.
  const files: string[] = [];
  const reading = siteReading(config);
  reading.tables = (pin) => siteTables(config, pin, (digest) => files.push(digest));
  const source = await readRedirects(redirects, reading, snapshots);
  const review = compileRedirects(source, { pages, fragments });
  await nextTurn();
  const missing = skipped(review, source.errors.length > 0, configured);
  if (configured) buildRedirectObject(review);
  await nextTurn();
  const index = new Map(review.rules.map((rule) => [rule.source, rule]));
  const rules = Object.assign(index, { suppressed: review.suppressed });
  const covered = coverageFor(visibility([facts]), site.privateValues);
  const inspected = await covered(rules, release.cr.entries, facts, release.sr.content_release);
  const summaries = prefixNotes(review, inspected, pages);
  const problems = ordered(review);
  await nextTurn();
  const revision = fingerprint([snapshots, files, problems]);
  const scrub = scrubberFor(site.privateValues);
  const report = safeReport(redirectReport(review), scrub);
  const tables = redirects.map((from) => safeTable(from, scrub));
  const summary = { release: release.id, configured, tables, fingerprint: revision, skipped: missing, ...report };
  const { entry, add } = visibleRows<z.output<typeof problem>>();
  const pause = timeSlice();
  for (const item of problems) {
    await pause();
    const coverage = summaries.get(item.at);
    add({ ...safeProblem(item, scrub), kind: item.kind, ...(coverage ? { coverage } : {}) });
  }
  return { ...entry, summary };
}

// Enough to notice an edited working file on a following page without reading its rows again.
function workingFiles(config: CredentialedSite, redirects: readonly RedirectSource[]) {
  const stamps = redirects.map((from) => {
    const source = config.sources.find(({ id }) => id === from.source);
    return source && isWorkingFolder(source) ? workingFileStamp(source, from.path) : null;
  });
  return Promise.all(stamps);
}

export const check = procedure
  .input(channel.extend(paging))
  .output(result)
  .query(async ({ ctx, input }) => {
    const { config, store, site } = await inspection(ctx, input.site);
    const release = await head(store, input.channel);
    if (!release) throw refusal('REDIRECTS_NO_RELEASE', 'not_found', 'There is no release on this channel.');
    const { redirects = [] } = await readCodeSiteConfig(store, release.sr.code_release);
    const snapshots = await readSourceInputs(config);
    const pin = ['check', site.id, input.channel, release.id, version(release.sr)];
    const files = await workingFiles(config, redirects);
    const key = [scope(ctx, site, config), pin, redirects, snapshots, files];
    const checked = { config, store, site, release, redirects, snapshots };
    const items = await paged('check', input, key, () => inspect(checked));
    const { summary } = items;
    const { page, ...counts } = windowOf(items, input, [...pin, summary.fingerprint]);
    return { ...summary, ...counts, problems: page };
  });
