// The summary of a `foliwake drive strip-ids` run: how many documents ended how, the totals, the slide IDs that
// changed, and why it stopped.
import type { StripReport, StripStatus } from './strip-ids.js';

const ORDER: readonly StripStatus[] = [
  'stripped',
  'would-strip',
  'nothing-to-do',
  'done-before',
  'cannot-read',
  'differs',
  'failed',
];

export function stripSummaryLines(report: StripReport): string[] {
  const counts = ORDER.map(
    (status) => [status, report.results.filter((r) => r.status === status).length] as const,
  ).filter(([, n]) => n > 0);
  const sum = (key: 'removed' | 'columns' | 'emptied' | 'kept') => report.results.reduce((n, r) => n + r[key], 0);
  const renamed = report.results.reduce((n, r) => n + r.renamed.length, 0);
  const lines = [
    '',
    `Documents: ${counts.map(([status, n]) => `${n} ${status}`).join(', ') || 'none'}.`,
    `IDs: ${sum('removed')} visible IDs removed, ${sum('columns')} ID columns deleted, ${sum('emptied')} emptied ` +
      `(tables with images), ${sum('kept')} answer IDs kept typed.`,
    `Slide IDs that become slugs (links to the old ones stop working): ${renamed}.`,
  ];
  if (report.stopped !== null) lines.push(`Stopped at ${report.stopped}`);
  if (report.results.some((r) => r.status === 'would-strip'))
    lines.push('Dry run: nothing was written. Run again with --apply to write.');
  return lines;
}

/** Whether the run should exit with status 1. */
export function stripFailed(report: StripReport): boolean {
  return (
    report.stopped !== null ||
    report.results.some((r) => r.status === 'failed' || r.status === 'cannot-read' || r.status === 'differs')
  );
}
