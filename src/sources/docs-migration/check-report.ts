// What `foliwake drive check` prints: the verdict (would a sync accept this document?), every diagnostic as a sync
// names it, every error of the converter, and with --diff-against the Markdown diff and what changed in the
// compiled page; or all of it as JSON (--json).
import type { CheckReport, DocCheck } from './check.js';
import type { CheckDiff } from './check-diff.js';

/** The report as text lines. */
export function checkLines(report: CheckReport): string[] {
  const { now } = report;
  const lines = [`Document ${now.documentId}${now.revisionId ? ` (revision ${now.revisionId})` : ''}`];
  lines.push(...verdictLines(report), ...diagnosticLines(now));
  if (!now.ignored && !now.hidden) lines.push(...now.unchecked.map((what) => `not checked: ${what}`));
  if (report.before !== null && report.diff !== null) lines.push('', ...diffLines(report.before, now, report.diff));
  return lines;
}

function verdictLines(report: CheckReport): string[] {
  const { now, rejection } = report;
  const warnings = now.diagnostics.filter((d) => d.severity === 'warning').length;
  if (now.hidden) return [`SKIPPED: a name on the path ${now.page} starts with "."; a sync does not list it.`];
  if (now.ignored) return [`SKIPPED: an ignore rule of the source matches ${now.page}; a sync does not read it.`];
  if (rejection === null) {
    return [`OK: no error found, ${warnings} warning(s); a sync would not reject this document for what was checked.`];
  }
  const errors = now.diagnostics.length - warnings;
  return [
    `REJECTED: ${errors} error(s); a sync that reads this document is rejected as a whole, no page changes.`,
    `  ${rejection.code}: ${rejection.message}`,
  ];
}

function diagnosticLines(check: DocCheck): string[] {
  const lines: string[] = [];
  for (const d of check.diagnostics) {
    lines.push(`${d.severity} ${d.code} (${d.operation}) ${d.text}`);
    if (d.fix) lines.push(`    fix: ${d.fix}`);
  }
  if (check.problems.length > 1) {
    lines.push(`Every error of the converter (a sync names the first, counts the others):`);
    lines.push(...check.problems.map((problem, i) => `  ${i + 1}. ${problem}`));
  }
  return lines;
}

/** The diff from the snapshot to now. */
function diffLines(before: DocCheck, now: DocCheck, diff: CheckDiff): string[] {
  const at = (check: DocCheck) => `${check.documentId}${check.revisionId ? ` revision ${check.revisionId}` : ''}`;
  const errors = (check: DocCheck) => check.diagnostics.filter((d) => d.severity === 'error').length;
  const lines = [`Before: ${errors(before)} error(s); now: ${errors(now)} error(s).`];
  if (diff.markdown.length === 0) lines.push('Markdown: no changes.');
  else lines.push(`--- before ${at(before)}`, `+++ now ${at(now)}`);
  for (const hunk of diff.markdown) {
    const range = `-${hunk.before.start},${hunk.before.count} +${hunk.now.start},${hunk.now.count}`;
    lines.push(`@@ ${range} @@${hunk.context ? ` ${hunk.context}` : ''}`, ...hunk.lines);
  }
  lines.push(compiledLine(diff));
  return lines;
}

function compiledLine(diff: CheckDiff): string {
  const { compiled } = diff;
  if (compiled === null) return `Compiled page: not compared (${diff.compiledNote ?? 'unknown'}).`;
  const fields = compiled.differences.filter((d) => d.field !== 'body').map((d) => d.field);
  const body = compiled.differences.length - fields.length;
  if (compiled.differences.length === 0) return `Compiled page: the same (${compiled.notes.length} accepted note(s)).`;
  const changed = [...fields, ...(body > 0 ? [`${body} body line(s)`] : [])].join(', ');
  return `Compiled page: changed: ${changed}; ${compiled.notes.length} accepted note(s) (--json lists them).`;
}

/** The report as JSON: the compiled pages by title, description, fields and errors (not their body or bytes). */
export function checkJson(report: CheckReport): unknown {
  const shown = (check: DocCheck | null) => {
    if (check === null) return null;
    const { compiled, ...rest } = check;
    if (compiled === null) return { ...rest, compiled: null };
    const { title, description, fields, errors } = compiled;
    return { ...rest, compiled: { title, description, fields, errors } };
  };
  return { ok: report.rejection === null, ...report, now: shown(report.now), before: shown(report.before) };
}
