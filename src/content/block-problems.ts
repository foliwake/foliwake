// Soft checks. What a page's site blocks
// need from the code (a block it defines, content its definition accepts) depends on the code,
// not on the page: in sync and preview such a problem is a warning on that page, and the block is
// shown as a visible problem box, so one page never stops a whole folder. Publication and release
// stay strict: publish compiles strictly, and a release refuses a preview entry with problems.
import type { Element } from 'hast';

import type { Diagnostic } from './diagnostics.js';
import { makeDiagnostic } from './diagnostics.js';
import type { SiteBlockIssue } from './site-blocks.js';

/**
 * What depends on the code: the block definitions (BLOCKS_*, BLOCKS_PACK_MISSING included) and the
 * template rule for blocks (TEMPLATE_BLOCK). Markdown structure stays an error.
 */
export const isCodeIssue = (code: string): boolean => code.startsWith('BLOCKS_') || code === 'TEMPLATE_BLOCK';

/** The diagnostic of an issue: a code issue in soft mode is a warning. */
export function blockIssueDiagnostic(issue: SiteBlockIssue, file: string, soft: boolean): Diagnostic {
  const diagnostic = makeDiagnostic({ code: issue.code, file, ...issue.position, component: issue.component, field: issue.field, message: issue.message, fix: issue.fix });
  return soft && isCodeIssue(issue.code) ? { ...diagnostic, severity: 'warning' } : diagnostic;
}

// One problem in the box: its code, what is wrong and, when the problem has one, the fix.
function problemText({ code, message, fix }: SiteBlockIssue): string {
  return fix ? `${code}: ${message} ${fix}` : `${code}: ${message}`;
}

/** What a soft-mode page shows instead of a block the code cannot build. */
export function problemBox(name: string, issues: readonly SiteBlockIssue[]): Element {
  const first = issues[0];
  const text = (value: string) => ({ type: 'text' as const, value });
  return {
    type: 'element',
    tagName: 'aside',
    properties: { dataFoliwakeProblem: first?.code ?? 'BLOCKS_UNKNOWN' },
    children: [
      { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'element', tagName: 'strong', properties: {}, children: [text(`Block :::${name} cannot be shown with this code.`)] }] },
      ...issues.map((issue) => {
        const children = [text(problemText(issue))];
        return { type: 'element' as const, tagName: 'p', properties: {}, children };
      }),
    ],
  };
}

/** Whether prepared HTML is such a box. */
export const isProblemBox = (hast: Element | undefined): boolean => hast?.properties.dataFoliwakeProblem !== undefined;

/** The problem codes a preview entry records (absent when none, so other entries keep their digests). */
export function problemsRecord(diagnostics: readonly Diagnostic[]): { problems?: string[] } {
  const codes = [...new Set(diagnostics.filter((d) => d.severity === 'warning' && isCodeIssue(d.code)).map((d) => d.code))].sort();
  return codes.length > 0 ? { problems: codes } : {};
}
