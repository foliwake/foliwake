// The summary of a `foliwake drive to-docs --tree` run: a table of statuses by kind, the reasons counted across
// pages, the notes (accepted differences), every lesson that did not move with its reason, and the files that stay
// in the old tree, grouped by why.
import type { BulkReport } from './bulk.js';

const STATUSES = ['done', 'skipped', 'differs', 'cannot-carry', 'failed'] as const;
const LABEL: Record<(typeof STATUSES)[number], string> = {
  done: 'ok',
  skipped: 'done before',
  differs: 'differs',
  'cannot-carry': 'cannot carry',
  failed: 'failed',
};
const LEFT_SHOWN = 5;

/** Whether the run failed: a lesson not moved, or a file no rule fits. */
export function bulkFailed(report: BulkReport): boolean {
  const notMoved = report.results.some((r) => r.status !== 'done' && r.status !== 'skipped');
  return notMoved || report.left.some((l) => l.error);
}

export function bulkSummaryLines(report: BulkReport): string[] {
  return ['', 'Summary', ...tableLines(report), ...reasonLines(report), ...notesLines(report), ...problemLines(report), ...leftLines(report), ...sourceLines(report), ...footLines(report)];
}

function tableLines(report: BulkReport): string[] {
  const kinds = [...new Set(report.results.map((r) => r.kind))].sort();
  const head = ['kind', ...STATUSES.map((s) => LABEL[s])];
  const rows = [...kinds, 'all'].map((kind) => {
    const mine = report.results.filter((r) => kind === 'all' || r.kind === kind);
    return [kind, ...STATUSES.map((s) => String(mine.filter((r) => r.status === s).length))];
  });
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] as string).length)));
  const line = (cells: string[]) => `  ${cells.map((c, i) => c.padEnd(widths[i] as number)).join('  ')}`.trimEnd();
  return [line(head), ...rows.map(line)];
}

/** How often each reason occurs and on how many pages, most pages first. */
function reasonLines(report: BulkReport): string[] {
  const pages = new Map<string, Set<string>>();
  const times = new Map<string, number>();
  for (const result of report.results) {
    for (const reason of result.reasons) {
      pages.set(reason, (pages.get(reason) ?? new Set()).add(result.document));
      times.set(reason, (times.get(reason) ?? 0) + 1);
    }
  }
  if (pages.size === 0) return [];
  const rows = [...pages].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  return ['', 'Reasons (times, pages):', ...rows.map(([reason, files]) => `  ${times.get(reason)} × ${files.size}  ${reason}`)];
}

/** The accepted differences: on how many pages, how often. */
function notesLines(report: BulkReport): string[] {
  const kinds = new Map<string, { pages: number; times: number }>();
  for (const result of report.results) {
    for (const [kind, n] of Object.entries(result.notes)) {
      const seen = kinds.get(kind) ?? { pages: 0, times: 0 };
      kinds.set(kind, { pages: seen.pages + 1, times: seen.times + n });
    }
  }
  if (kinds.size === 0) return [];
  const rows = [...kinds].map(([kind, { pages, times }]) => `  ${kind}: ${times} on ${pages} page${pages === 1 ? '' : 's'}`);
  return ['', 'Notes (accepted, see each report):', ...rows];
}

function problemLines(report: BulkReport): string[] {
  const failed = report.results.filter((r) => r.status !== 'done' && r.status !== 'skipped');
  if (failed.length === 0) return [];
  const lines = failed.map((r) => `  ${LABEL[r.status as keyof typeof LABEL]}: ${r.document}\n    ${r.detail ?? ''}`);
  return ['', `Not moved (${failed.length}; the full report is <name>.report.txt beside each Word file):`, ...lines];
}

function leftLines(report: BulkReport): string[] {
  if (report.left.length === 0 && report.ignored === 0) return [];
  const byReason = new Map<string, string[]>();
  for (const left of report.left) {
    const reason = left.error ? 'fits no rule (an error)' : left.reason;
    byReason.set(reason, [...(byReason.get(reason) ?? []), left.error ? `${left.document}: ${left.reason}` : left.document]);
  }
  const lines = ['', 'Staying in the old tree only (not in the new one):'];
  for (const [reason, documents] of byReason) {
    lines.push(`  ${reason}: ${documents.length}`);
    lines.push(...documents.slice(0, LEFT_SHOWN).map((d) => `    ${d}`));
    if (documents.length > LEFT_SHOWN) lines.push(`    … and ${documents.length - LEFT_SHOWN} more`);
  }
  if (report.ignored > 0) lines.push(`  skipped by an ignore rule (not pages): ${report.ignored}`);
  return lines;
}

function sourceLines(report: BulkReport): string[] {
  const { source } = report;
  if (source === null) return [];
  return [
    '',
    'The new tree is read by a second source (its pages under the path prefix; the old source stays as it is):',
    `  ${source.source}`,
    `  ${source.mappings} (its rules)`,
    'After the upload, with the ID of the new folder:',
    ...source.commands.map((command) => `  ${command}`),
  ];
}

function footLines(report: BulkReport): string[] {
  const lines = [''];
  if (report.manifest) lines.push(`Manifest: ${report.manifest} (run again to retry what is not done; done lessons are skipped).`);
  lines.push(bulkFailed(report) ? 'Not every file moved: see above.' : 'Every file moved and compiles to the same page.');
  return lines;
}
