import { z } from 'zod';
import { isPattern, otherSlash, parts } from '@foliwake/release-formats/redirects';
import type { Problem } from '../../redirects/rows.js';
import { visibility } from './access.js';
import { coverage, coverageFor, type Inspected } from './coverage.js';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { siteSecretValues } from '../../collections/reading.js';
import { siteTables, tableDigests } from '../../collections/table-source.js';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import { readSourceInputs } from '../../operations/source-inputs.js';
import { readCodeSiteConfig } from '../../publish/code-artifact.js';
import { redirectReport } from '../../publish/redirect-steps.js';
import { compileRedirects, type RedirectReview } from '../../redirects/compile.js';
import { buildRedirectObject } from '../../redirects/object.js';
import { readRedirects } from '../../redirects/read.js';
import { secretMatcher } from '../../tabular/site-secrets.js';
import { refusal } from '../errors.js';
import { redirectReportSchema, safeProblem, safeReport } from '../redirect-report.js';
import { siteReleaseId } from '../release-ids.js';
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
    const { config, store, site } = await inspection(ctx, input.site);
    const selected = await head(store, input.channel);
    if (!selected) throw refusal('REDIRECTS_NO_RELEASE', 'not_found', 'There is no release on this channel.');
    const { redirects = [] } = await readCodeSiteConfig(store, selected.sr.code_release);
    const configured = redirects.length > 0;
    const snapshots = await readSourceInputs(config);
    const secrets = await siteSecretValues(config).catch(() => null);
    const pin = ['check', site.id, input.channel, selected.id, version(selected.sr)];
    const key = [scope(ctx, site, config), pin, redirects, snapshots, secrets];

    async function current({ digest }: { digest: string }) {
      const files = await tableDigests(config, snapshots, redirects).catch(() => null);
      return files !== null && fingerprint(files) === digest;
    }

    const items = await paged('check', input, key, async () => {
      const release = await selected.load();
      const facts = await readCodeFacts(store, release.sr.code_release);
      const fragments = fragmentPaths(facts.chrome, release.cr.entries);
      const pages = new Set(Object.keys(release.cr.entries));
      const files: string[] = [];
      const tables = siteTables(config, snapshots, (digest) => files.push(digest));
      const reading = {
        tables: () => tables,
        async secrets() {
          if (!secrets) throw new Error('Cannot check credentials.');
          return secretMatcher(secrets);
        },
      };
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
      const scrub = scrubberFor(site.privateValues);
      const summary = {
        release: release.id,
        configured,
        fingerprint: revision,
        skipped: missing,
        ...safeReport(redirectReport(review), scrub),
      };
      const { entry, add } = visibleRows<z.output<typeof problem>>();
      for (const item of problems) {
        const coverage = summaries.get(item.at);
        add({ ...safeProblem(item, scrub), kind: item.kind, ...(coverage ? { coverage } : {}) });
      }
      return { ...entry, summary, digest: fingerprint(files) };
    }, current);
    const { page, ...counts } = windowOf(items.rows, input, [...pin, items.summary.fingerprint]);
    return { ...items.summary, ...counts, problems: page };
  });
