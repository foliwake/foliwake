// Diagnostic objects (§7.1), ordering and terminal form.

import { SEVERITY, type Diagnostic, type Severity } from '@foliwake/release-formats/diagnostic-types';

export { SEVERITY };
export type { Diagnostic, Severity };

export interface DiagnosticInput {
  code: string;
  file: string;
  line?: number;
  column?: number;
  component?: string | null;
  field?: string | null;
  message: string;
  fix?: string | null;
}

// Severity per stable code (§7.3). Codes not listed here are errors, including
// the image codes CONTENT_IMAGE_TOO_LARGE and CONTENT_IMAGE_DECODE.
const WARNING_CODES = new Set([
  'CONTENT_HEADING_SKIP',
  'CONTENT_TABLE_RAGGED',
  'CONTENT_TABLE_EMPTY',
  'CONTENT_TABLE_MALFORMED',
  'CONTENT_LINK_UNKNOWN_PATH',
  'CONTENT_LINK_UNNAMED',
  'CONTENT_IMAGE_ALT_MISSING',
  'COMPONENT_FENCE_CASE',
  'CODE_ASSET_UNDECLARED',
  'SECTION_SETEXT_HEADING',
  'SECTION_RULE_NOT_SEPARATOR',
  // An empty section is skipped, not refused; a metadata-only one is SECTION_METADATA_ONLY.
  'SECTION_EMPTY',
  'CONTENT_FRONT_MATTER_FIELD_SUSPECT',
  'CONTENT_PATH_OVERRIDES_MAPPING',
  'MAPPINGS_RULE_UNUSED',
  'MAPPINGS_RULE_SHADOWED',
  // Inline references (content-components.md §3.7): the value is shown as code and marked; a missing set is an error.
  'REFERENCE_UNKNOWN',
  'REFERENCE_VALUE_INVALID',
  // The answers of a variant whose answer IDs the block definition lists (`variantIds`) differ from them: the block
  // still renders, the site decides what it shows.
  'BLOCKS_VARIANT_IDS_MISMATCH',
  // Narration audio made from an older text of its chapter (narration.ts): the page still renders.
  'CONTENT_DATA_NARRATION_STALE',
  // A link to a file of a kind the site does not take (data-not-allowed.ts): the page renders, the link is dead.
  'CONTENT_DATA_NOT_ALLOWED',
  // A large indexed file beside its pointer: compared with the pointer, its whole check left to the server.
  'CONTENT_DATA_PARTLY_CHECKED',
]);

export function severityOf(code: string): Severity {
  return WARNING_CODES.has(code) ? SEVERITY.warning : SEVERITY.error;
}

/**
 * Builds a diagnostic with every §7.1 key present, in contract key order.
 */
export function makeDiagnostic({
  code,
  file,
  line = 1,
  column = 1,
  component = null,
  field = null,
  message,
  fix = null,
}: DiagnosticInput): Diagnostic {
  return {
    code,
    severity: severityOf(code),
    file,
    line,
    column,
    component,
    field,
    message,
    fix,
  };
}

function compareStrings(a: string | null | undefined, b: string | null | undefined): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return a < b ? -1 : 1;
}

// Sorted by file, line and column (§3.4); code, field and message break ties
// so the order is fully deterministic.
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compareStrings(a.file, b.file) ||
    a.line - b.line ||
    a.column - b.column ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.field, b.field) ||
    compareStrings(a.message, b.message)
  );
}

export function sortDiagnostics(list: readonly Diagnostic[]): Diagnostic[] {
  return [...list].sort(compareDiagnostics);
}

export function hasErrors(list: readonly Diagnostic[]): boolean {
  return list.some((d) => d.severity === SEVERITY.error);
}

/**
 * §7.1 terminal form:
 *   file:line:col severity CODE [component] [field]: message
 *       fix: …
 */
export function formatDiagnostic(diagnostic: Diagnostic): string {
  const { file, line, column, severity, code, component, field, message, fix } = diagnostic;
  let head = `${file}:${line}:${column} ${severity} ${code}`;
  if (component) head += ` ${component}`;
  if (field) head += ` ${field}`;
  head += `: ${message}`;
  return fix ? `${head}\n    fix: ${fix}` : head;
}

// Levenshtein distance, used for "Did you mean …?" suggestions.
function distance(a: string, b: string): number {
  const row: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j] as number; // j <= b.length: inside the row
      row[j] = Math.min(current + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length] as number;
}

/** Closest allowed name within `maxDistance` edits (or a case-only difference), else null. */
export function suggestName(name: string, allowed: Iterable<string>, maxDistance = 2): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const d = candidate.toLowerCase() === name.toLowerCase() ? 0 : distance(name, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return bestDistance <= maxDistance ? best : null;
}
