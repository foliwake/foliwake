// The summary of a `foliwake drive stamp-ids` run: how many documents ended how, the totals, and why it stopped.
import type { StampReport, StampStatus } from './stamp-ids.js';

const ORDER: readonly StampStatus[] = ['stamped', 'would-stamp', 'nothing-to-do', 'cannot-read', 'differs', 'failed'];

export function stampSummaryLines(report: StampReport): string[] {
  const counts = ORDER.map(
    (status) => [status, report.results.filter((r) => r.status === status).length] as const,
  ).filter(([, n]) => n > 0);
  const sum = (key: 'ranges' | 'removed' | 'columns') => report.results.reduce((n, r) => n + r[key], 0);
  const lines = [
    '',
    `Documents: ${counts.map(([status, n]) => `${n} ${status}`).join(', ') || 'none'}.`,
    `IDs: ${sum('ranges')} named ranges, ${sum('removed')} visible IDs removed, ${sum('columns')} ID columns.`,
  ];
  if (report.stopped !== null) lines.push(`Stopped at ${report.stopped}`);
  if (report.results.some((r) => r.status === 'would-stamp'))
    lines.push('Dry run: nothing was written. Run again with --apply to write.');
  return lines;
}

/** Whether the run should exit with status 1. */
export function stampFailed(report: StampReport): boolean {
  return (
    report.stopped !== null ||
    report.results.some((r) => r.status === 'failed' || r.status === 'cannot-read' || r.status === 'differs')
  );
}
