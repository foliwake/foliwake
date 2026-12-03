// The site-block step of a page: `:::name` blocks read against the code's block
// definitions and the template rules of its templates. In soft mode (sync and preview,
// src/content/block-problems.ts) whatever depends on the code is a warning on this page, and a
// block the code cannot show (no definitions at all, an unknown or incompatible block, a block
// the page's template does not allow) is a visible problem box; strictly it is an error.
import type { Root, RootContent } from 'mdast';

import { type TemplateRegistry, templateBlockProblems } from '@foliwake/release-formats/templates';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { blockIssueDiagnostic, isCodeIssue, problemBox } from './block-problems.js';
import type { Diagnostic, DiagnosticInput } from './diagnostics.js';
import type { BlockPack } from './pack.js';
import { extractSiteBlocks } from './site-blocks.js';

const NO_BLOCKS: BlockPack = Object.freeze({ digest: '', blocks: new Map() });
const PACK_MISSING = 'The page uses site blocks, but the site code defines none.';
const PACK_MISSING_FIX = 'Define the blocks in the site code as `components/<name>/<name>.json` (`foliwake page check` lists their problems).';

type Report = (code: string, position: SourcePosition, message: string, fix?: string | null, extra?: Partial<DiagnosticInput>) => number;

export interface SiteBlockStep {
  /** Strict mode without definitions: the page stops here with BLOCKS_PACK_MISSING at this position. */
  missingAt: SourcePosition | null;
  extracted: ReturnType<typeof extractSiteBlocks>;
}

// A prepared block's node at a use's position becomes a problem box (a block the template does not allow).
function boxAt(tree: Root, at: SourcePosition, name: string, issue: { code: string; message: string }): void {
  const node = tree.children.find((child: RootContent) => (child as { type: string }).type === 'componentFence' && child.position?.start.line === at.line && child.position.start.column === at.column);
  if (node) (node as unknown as { data: { hast: unknown } }).data.hast = problemBox(name, [{ code: issue.code, position: at, component: name, field: null, message: issue.message, fix: null }]);
}

export function readPageSiteBlocks(options: {
  tree: Root;
  text: string;
  dialect: string;
  siteBlocks: { pack: BlockPack | null; problem?: string; soft?: boolean } | undefined;
  templates: TemplateRegistry | null | undefined;
  template: string | null;
  file: string;
  report: Report;
  diagnostics: Diagnostic[];
}): SiteBlockStep {
  const { tree, text, dialect, siteBlocks, templates, template, file, report, diagnostics } = options;
  const soft = siteBlocks?.soft === true;
  const hasPack = Boolean(siteBlocks?.pack);
  const empty = { names: [], uses: [], issues: [], images: [] };
  if (!hasPack && dialect === 'blocks-v2' && !soft) return { missingAt: { line: 1, column: 1 }, extracted: empty };
  const extracted = extractSiteBlocks(tree, text, siteBlocks?.pack ?? NO_BLOCKS, soft);
  // A blocks-v3 page without definitions is fine until it uses a block.
  if (!hasPack && extracted.uses.length > 0 && !soft) return { missingAt: extracted.uses[0].position, extracted };
  const first = diagnostics.length;
  if (!hasPack && (extracted.uses.length > 0 || dialect === 'blocks-v2')) report('BLOCKS_PACK_MISSING', extracted.uses[0]?.position ?? { line: 1, column: 1 }, siteBlocks?.problem ?? PACK_MISSING, PACK_MISSING_FIX);
  for (const issue of extracted.issues) diagnostics.push(blockIssueDiagnostic(issue, file, soft));
  if (templates !== undefined) {
    for (const use of extracted.uses) {
      for (const problem of templateBlockProblems(template, [use.name], templates)) {
        report(problem.code, use.position, problem.message, problem.fix, { component: use.name });
        if (soft) boxAt(tree, use.position, use.name, problem);
      }
    }
  }
  if (soft) for (const diagnostic of diagnostics.slice(first)) if (isCodeIssue(diagnostic.code)) diagnostic.severity = 'warning';
  return { missingAt: null, extracted };
}

/** The pack-missing report of a page that stops (strict mode), with the reason the caller gave. */
export function reportPackMissing(report: Report, at: SourcePosition, problem: string | undefined): void {
  report('BLOCKS_PACK_MISSING', at, problem ?? PACK_MISSING, PACK_MISSING_FIX);
}
