// Diagnostic objects (§7.1), ordering and terminal form.

import { SEVERITY, type Diagnostic, type Severity } from '@foliwake/release-formats/diagnostic-types';

import { editDistance } from './near-names.js';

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
  /** The reference to an item of the media catalog it is about, as written; no part of the diagnostic's record. */
  asset?: string | undefined;
}

/** The references that diagnostics were made about. It is kept beside them, so that no answer or record changes. */
const assets = new WeakMap<Diagnostic, string>();

/** The reference to an item of the media catalog this very diagnostic was made about; null: it is about none. */
export const assetOf = (diagnostic: Diagnostic): string | null => assets.get(diagnostic) ?? null;

// Severity per stable code (§7.3). Codes not listed here are errors, including
// the image codes CONTENT_IMAGE_TOO_LARGE and CONTENT_IMAGE_DECODE.
const WARNING_CODES = new Set([
  'CONTENT_HEADING_SKIP',
  'CONTENT_TABLE_RAGGED',
  'CONTENT_TABLE_EMPTY',
  'CONTENT_TABLE_MALFORMED',
  'CONTENT_LINK_UNKNOWN_PATH',
  'CONTENT_LINK_UNNAMED',
  // A link to a place of its own page that one version of the page does not have (version-links.ts).
  'ACCESS_LINK_LOST',
  'CONTENT_IMAGE_ALT_MISSING',
  'COMPONENT_FENCE_CASE',
  // A block marker that the page shows as text (unread-blocks.ts).
  'MARKDOWN_BLOCK_AS_TEXT',
  // What looks like the mark of a closed block, in code (access-signs.ts).
  'ACCESS_MARK_AS_TEXT',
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
  // An item of the media catalog that could not be looked up where the page is worked on (page-assets.ts).
  'CONTENT_ASSET_UNCHECKED',
  // A page that `languages` of site.yaml leaves out of its group, told by `foliwake dev` (server/dev-languages.ts).
  'CONTENT_LANGUAGE_LEFT_OUT',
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
  asset,
}: DiagnosticInput): Diagnostic {
  const diagnostic = {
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
  if (asset !== undefined) assets.set(diagnostic, asset);
  return diagnostic;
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

/** Closest allowed name within `maxDistance` edits (or a case-only difference), else null. */
export function suggestName(name: string, allowed: Iterable<string>, maxDistance = 2): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const d = candidate.toLowerCase() === name.toLowerCase() ? 0 : editDistance(name, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return bestDistance <= maxDistance ? best : null;
}
