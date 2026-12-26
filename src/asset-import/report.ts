// What `asset import` prints: a plan with everything a person has to look at before it is applied, and how a run ended.
import type { RowOutcome } from './apply.js';
import type { Plan } from './plan.js';
import type { RewriteReport } from './rewrite.js';
import type { Verdict } from './verify.js';

const section = (title: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)];

export function planLines(plan: Plan): string[] {
  const { rows, uses, blocked, report, content, pages, live } = plan;
  const toCreate = rows.filter(({ request }) => request !== null);
  const revision = content.revision === null ? '' : `, commit ${content.revision.slice(0, 12)}`;
  return [
    `${content.folder}${revision}: ${pages.length} page(s), compared with live ${live ?? '(none)'}.`,
    `${uses.length} use(s) of ${rows.length} picture(s): ${toCreate.length} to create, ` +
      `${rows.length - toCreate.length} already there.`,
    ...section(
      'Same bytes under several names',
      report.sameBytes.map((paths) => paths.join(', ')),
    ),
    ...section('Entries no page uses, not imported', report.unused),
    ...section('Recordings and data files, not imported', report.otherFiles),
    ...section(
      'This plan cannot be applied',
      blocked.map(({ code, message }) => `${code}: ${message}`),
    ),
  ];
}

export function outcomeLine(outcome: RowOutcome): string {
  if (outcome.outcome === 'skipped') return `skipped ${outcome.to}: ${outcome.why}`;
  return `${outcome.outcome === 'made' ? 'created' : 'there  '} ${outcome.to}`;
}

export function appliedLine(outcomes: readonly RowOutcome[]): string {
  const count = (wanted: RowOutcome['outcome']) => outcomes.filter(({ outcome }) => outcome === wanted).length;
  return `${count('made')} created, ${count('there')} already there, ${count('skipped')} skipped.`;
}

export function verdictLines({ pages, uses, differences, preview }: Verdict): string[] {
  const where = preview === null ? 'the media catalog' : `the preview ${preview}`;
  if (differences.length === 0) {
    const same = preview === null ? '' : `All ${pages} page(s) have the HTML that was live. `;
    return [`${same}All ${uses} use(s) have the same picture in ${where}.`];
  }
  return [
    ...differences.map(({ page, use, why }) => `differs ${[page, use?.occ, use?.picture].join(' ').trim()}: ${why}`),
    `${differences.length} difference(s) in ${where}.`,
  ];
}

export function rewrittenLines({ rewritten, before, inGit }: RewriteReport, planFile: string): string[] {
  const earlier = before.length === 0 ? '' : `, ${before.length} rewritten before`;
  return [
    `${rewritten.length} page(s) rewritten${earlier}. Nothing was committed. Next:`,
    inGit ? '  1. look at the difference: `git diff`' : '  1. look at the pages (this folder is not in git)',
    inGit ? '  2. commit it, sync the source and preview the site' : '  2. preview the site',
    `  3. foliwake asset import --verify ${planFile} --preview`,
  ];
}
