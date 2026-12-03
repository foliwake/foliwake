// What each path mapping rule of a source catches in the dry run (`foliwake source mappings check`):
// every rule is tried on every document, not only the first that fits, so a rule that catches nothing
// (MAPPINGS_RULE_UNUSED) or whose documents an earlier rule takes (MAPPINGS_RULE_SHADOWED) is shown
// before a sync. Whether one rule hides another is not computed from the patterns themselves
// (content-source-plugins.md §5.1): only the documents the source has now count.
import { z } from 'zod';

import { type Diagnostic, makeDiagnostic } from '../../content/diagnostics.js';
import { type MappingRule, compileRules, rulesMatching } from '../../sources/mappings.js';

export const ruleCoverageRow = z.object({
  /** 1-based, as in messages. */
  rule: z.number(),
  match: z.string(),
  /** Documents this rule gives their values (it is the first that fits them). */
  documents: z.number(),
  /** Documents it fits but an earlier rule takes. */
  shadowed: z.number(),
  /** The earlier rules that take them, in order; [] when none. */
  shadowedBy: z.array(z.number()),
  /** One of those documents; null when none. */
  example: z.string().nullable(),
  /**
   * An `ignore` rule checked against a snapshot: the documents it ignores were dropped while the source was
   * read (they never reach a snapshot), so finding none proves nothing and no MAPPINGS_RULE_UNUSED is reported.
   * Absent from older results.
   */
  ignoreNotChecked: z.boolean().optional(),
});

export type RuleCoverage = z.infer<typeof ruleCoverageRow>;

/**
 * The coverage of each rule over `documents`, and a warning for each rule that gives no document its values.
 * `snapshot`: the documents are a snapshot's, which never holds an ignored document (the sync drops them
 * while it reads the source), so an `ignore` rule is not reported unused there (2026-11-15: rules removed
 * after such a false warning made the next sync fail with SOURCE_PATH_UNMAPPED).
 */
export function ruleCoverage(rules: readonly MappingRule[], documents: readonly string[], sourceId: string, { snapshot = false }: { snapshot?: boolean } = {}) {
  const compiled = compileRules(rules);
  const rows: RuleCoverage[] = compiled.map((c) => ({ rule: c.number, match: c.rule.match, documents: 0, shadowed: 0, shadowedBy: [], example: null, ...(snapshot && c.rule.ignore ? { ignoreNotChecked: true } : {}) }));
  for (const document of documents) {
    const [first, ...others] = rulesMatching(compiled, document);
    if (first === undefined) continue;
    rows[first - 1].documents += 1;
    for (const number of others) {
      const row = rows[number - 1];
      row.shadowed += 1;
      row.example ??= document;
      if (!row.shadowedBy.includes(first)) row.shadowedBy.push(first);
    }
  }
  for (const row of rows) row.shadowedBy.sort((a, b) => a - b);
  const diagnostics: Diagnostic[] = [];
  for (const row of rows.filter((r) => r.documents === 0)) {
    const at = { file: `source "${sourceId}" mappings`, field: `rule ${row.rule}` };
    if (row.shadowed === 0) {
      if (row.ignoreNotChecked) continue;
      const message = `Rule ${row.rule} (${JSON.stringify(row.match)}) fits no document of the source.`;
      const fix = 'Check its "match" against the document paths listed above, or remove the rule.';
      diagnostics.push(makeDiagnostic({ code: 'MAPPINGS_RULE_UNUSED', ...at, message, fix }));
      continue;
    }
    const by = row.shadowedBy.map((n) => `rule ${n}`).join(', ');
    const message = `Rule ${row.rule} fits ${row.shadowed} document(s), but ${by} above take(s) all of them (e.g. ${JSON.stringify(row.example)}).`;
    const fix = `Move rule ${row.rule} above ${by}, or narrow the "match" of ${by} (e.g. {lang:ru|en|ka}).`;
    diagnostics.push(makeDiagnostic({ code: 'MAPPINGS_RULE_SHADOWED', ...at, message, fix }));
  }
  return { rows, diagnostics };
}

/** The summary line of the rules: `rule 1: 72 documents, rule 3: 0 (shadowed by rule 1: …/questions.md)`. */
export function coverageSummary(rows: readonly RuleCoverage[]): string {
  return rows
    .map((row) => {
      if (row.ignoreNotChecked && row.shadowed === 0) return `rule ${row.rule}: ignore, not checked against the snapshot`;
      const hidden = row.shadowed > 0 ? ` (${row.shadowed} shadowed by rule ${row.shadowedBy.join(', ')}: ${row.example})` : '';
      return `rule ${row.rule}: ${row.documents}${hidden}`;
    })
    .join('; ');
}
