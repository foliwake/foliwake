// The front matter step of one page (page.ts): the front matter rules, the values of a source path
// mapping where the file writes none, the page result's metadata and the template's `paths` guard.
// A file a mapping rule matched may leave its front matter out (content-components.md §2.2).

import type { Root, Yaml } from 'mdast';
import { type TemplateRegistry, templatePathProblem } from '@foliwake/release-formats/templates';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import type { Diagnostic, DiagnosticInput } from './diagnostics.js';
import { type FrontMatterResult, applyFrontMatter, requiredKeysFix, validateFrontMatter } from './frontmatter.js';
import type { PageIndex, PageResult } from './page.js';
import { type PageMapping, frontMatterOptions, mergeAssignedId, mergeMapping } from './page-mapping.js';

type Report = (code: string, position: SourcePosition, message: string, fix?: string | null, extra?: Partial<DiagnosticInput>) => number;

export interface FrontMatterStep {
  /** The parsed file: its front matter is its first node, when it has one. */
  tree: Root;
  /** The file's text (`tree` parsed from it). */
  text: string;
  /** cwd-relative file for diagnostics. */
  file: string;
  /** The file's source path mapping or assigned page ID (null: none applies; never `ignore` or `problem` here). */
  mapping: PageMapping | null;
  /** As ProcessPageOptions `templates`: absent, the template rules are not applied. */
  templates: TemplateRegistry | null | undefined;
  result: PageResult;
  index: PageIndex;
  report: Report;
  diagnostics: Diagnostic[];
}

/** The fix of an empty file: the front matter keys it must write (none when its rule gives them), and a `#` heading. */
export function emptyFileFix(mapping: PageMapping | null): string {
  const keys = requiredKeysFix(frontMatterOptions(mapping));
  return keys === null ? 'Write the page: its `#` heading and its text.' : `Add front matter (${keys.replaceAll(':', '')}) and a \`#\` heading.`;
}

/**
 * Validates the front matter, adds the mapping's values and copies the metadata into `result` and `index`.
 * Null when the file has no front matter and needs one (CONTENT_FRONT_MATTER_MISSING is reported): it has
 * no matched rule, or its first line is a `---` that is never closed.
 */
export function readFrontMatter({ tree, text, file, mapping, templates, result, index, report, diagnostics }: FrontMatterStep): FrontMatterResult | null {
  const first = tree.children[0];
  const yaml = first?.type === 'yaml' ? first : null;
  // A file opening with a `---` line that is never closed (then a thematic break): never read as no front matter.
  const unclosed = yaml === null && /^---[ \t]*(?:\r\n|\n|\r|$)/u.test(text);
  if (yaml === null && (mapping?.kind !== 'page' || unclosed)) {
    const keys = requiredKeysFix(frontMatterOptions(mapping)) ?? '`key: value`';
    const fix = unclosed
      ? 'Close the front matter: add a `---` line after its last `key: value` line.'
      : `Start the file with \`---\`, then ${keys} lines, then a closing \`---\`.`;
    report('CONTENT_FRONT_MATTER_MISSING', { line: 1, column: 1 }, 'The file has no front matter (or its closing `---` line is missing).', fix);
    return null;
  }
  const frontMatter = validateFrontMatter(yaml, file, frontMatterOptions(mapping));
  diagnostics.push(...frontMatter.diagnostics);
  mergeAssignedId(frontMatter, mapping);
  if (mapping?.kind === 'page') {
    mergeMapping(frontMatter, mapping, (code, position, field, message, fix) => report(code, position, message, fix, { field }));
    result.mapped = mapping.values;
  }
  applyFrontMatter(result, index, frontMatter);
  if (templates !== undefined && result.path !== null) {
    const problem = templatePathProblem({ path: result.path, template: frontMatter.template }, templates);
    if (problem) report(problem.code, frontMatter.positions.template ?? { line: 1, column: 1 }, problem.message, problem.fix, { field: 'template' });
  }
  return frontMatter;
}
