// What `asset import` prints: a plan with everything a person has to look at before it is applied, and how a run ended.
import type { RowOutcome } from './apply.js';
import type { Plan } from './plan.js';
import type { Verdict } from './verify.js';

const section = (title: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)];

export function planLines(plan: Plan): string[] {
  const { rows, uses, blocked, report, content, live } = plan;
  const toCreate = rows.filter(({ request }) => request !== null);
  const commit = content.commit === null ? 'no git commit' : `commit ${content.commit.slice(0, 12)}`;
  const state = content.dirty ? `${commit} with local changes` : commit;
  return [
    `${content.folder}: ${content.pages} page(s), ${state}.`,
    live === null
      ? 'The site has no live release to compare the pages with.'
      : `Compared with the live release ${live}.`,
    `${uses.length} use(s) of ${rows.length} picture(s): ${toCreate.length} to create, ` +
      `${rows.length - toCreate.length} already there.`,
    ...section(
      'Same bytes under several names',
      report.sameBytes.map((paths) => paths.join(', ')),
    ),
    ...section('Entries no page uses, not imported', report.unused),
    ...section('Recordings and data files, not imported', report.otherFiles),
    ...section('Pages that are not live, not compared', report.notLive),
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

export function verdictLines({ uses, differences, preview }: Verdict): string[] {
  const where = preview === null ? 'the media catalog' : `the preview ${preview}`;
  if (differences.length === 0) return [`All ${uses} use(s) have the same picture in ${where}.`];
  return [
    ...differences.map(({ page, occ, picture, why }) => `differs ${page} ${occ} ${picture}: ${why}`),
    `${differences.length} of ${uses} use(s) differ in ${where}.`,
  ];
}
