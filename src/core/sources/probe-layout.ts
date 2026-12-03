// The page addresses a probed source would give its documents (`sources.probe` layout), and the
// owned paths that would cover them. By the same rule functions as a sync and as
// `source mappings check` (mapDocument, ruleCoverage), over the documents the listing found:
// no file is read, so a document without a rule path is "decided by the file" (its `path:` line).
import { type Ownership, overlaps, parseOwnership } from '../../sources/config.js';
import { type MappingRule, compileRules, mapDocument, ruleFieldNames } from '../../sources/mappings.js';
import { type RuleCoverage, ruleCoverage } from './mappings-coverage.js';

export type LayoutOutcome = 'page' | 'file' | 'ignored' | 'unmapped' | 'invalid';

export interface LayoutRow {
  document: string;
  /** The page path the rules give; null: decided by the file, or not a page. */
  pagePath: string | null;
  outcome: LayoutOutcome;
  /** The rule that decided (`rule N of source "x"`); null: none. */
  rule: string | null;
  problem: string | null;
}

export interface Layout {
  rows: LayoutRow[];
  unmatched: number;
  duplicates: { pagePath: string; documents: string[] }[];
  coverage: RuleCoverage[];
}

function rowOf(
  rules: ReturnType<typeof compileRules>,
  document: string,
  sourceId: string,
  fields: string[],
): LayoutRow {
  if (rules.length === 0) return { document, pagePath: null, outcome: 'file', rule: null, problem: null };
  const mapping = mapDocument(rules, document, sourceId, fields);
  if (mapping.kind === 'ignore')
    return { document, pagePath: null, outcome: 'ignored', rule: mapping.rule, problem: null };
  if (mapping.kind === 'page') {
    const pagePath = mapping.values.path ?? null;
    return { document, pagePath, outcome: pagePath === null ? 'file' : 'page', rule: mapping.rule, problem: null };
  }
  if (mapping.kind !== 'problem') return { document, pagePath: null, outcome: 'file', rule: null, problem: null };
  const outcome = mapping.code === 'SOURCE_PATH_UNMAPPED' ? 'unmapped' : 'invalid';
  return { document, pagePath: null, outcome, rule: null, problem: `${mapping.message} ${mapping.fix}` };
}

function duplicatesOf(rows: readonly LayoutRow[]): Layout['duplicates'] {
  const byPath = new Map<string, string[]>();
  for (const row of rows) {
    if (row.pagePath !== null) byPath.set(row.pagePath, [...(byPath.get(row.pagePath) ?? []), row.document]);
  }
  return [...byPath]
    .filter(([, documents]) => documents.length > 1)
    .map(([pagePath, documents]) => ({ pagePath, documents }));
}

/** The layout of `documents` (source-relative paths) with `rules`. */
export function layoutOf(rules: readonly MappingRule[], documents: readonly string[], sourceId: string): Layout {
  const compiled = compileRules(rules);
  const fields = ruleFieldNames(compiled);
  const rows = documents.map((document) => rowOf(compiled, document, sourceId, fields));
  const unmatched = rows.filter((row) => row.outcome === 'unmapped' || row.outcome === 'invalid').length;
  const coverage = rules.length === 0 ? [] : ruleCoverage(rules, documents, sourceId).rows;
  return { rows, unmatched, duplicates: duplicatesOf(rows), coverage };
}

/** Owned paths that cover the addresses: the first segment of each (`/lessons`), `=/` for the home page. */
export function suggestedOwns(pagePaths: readonly string[]): string[] {
  const owns = new Set<string>();
  for (const pagePath of pagePaths) {
    const first = pagePath.split('/')[1] ?? '';
    owns.add(first === '' ? '=/' : `/${first}`);
  }
  return [...owns].sort();
}

/** The other sources whose owned paths overlap one of `owns`. */
export function overlapsWith(
  others: readonly { id: string; ownership: readonly Ownership[] }[],
  owns: readonly string[],
) {
  const found: { source: string; path: string }[] = [];
  for (const text of owns) {
    const parsed = parseOwnership(text);
    if (!parsed.ok) continue;
    for (const other of others) {
      if (other.ownership.some((own) => overlaps(own, parsed.ownership))) found.push({ source: other.id, path: text });
    }
  }
  return found;
}
