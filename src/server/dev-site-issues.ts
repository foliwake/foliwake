// The site code problems of a dev rebuild (server.ts loadSite): block definition problems refuse the
// blocks of every page; the other problems (templates, settings, references…) and the used components the
// descriptor lacks are only shown.
import { checkUsedComponents } from '../content/descriptor-check.js';
import { compareDiagnostics } from '../content/diagnostics.js';
import type { SiteResult } from '../content/index.js';
import type { SiteCode } from '../content/site-code.js';

type Issue = SiteCode['issues'][number];

/** Problems that are not block definitions: shown in the terminal, pages still use the blocks. */
const NOT_DEFINITIONS = new Set([
  'TEMPLATE_DEFINITION_INVALID',
  'SITE_CONFIG_INVALID',
  'BLOCK_PRESET_UNKNOWN',
  'EDITOR_CONFIG_INVALID',
  'REFERENCES_TABLE_INVALID',
  'REFERENCES_IMAGE_MISSING',
]);

function shownIssue(issue: Issue): string {
  const where = issue.pointer ? `${issue.file} ${issue.pointer}` : issue.file;
  return `${where}: ${issue.message}`;
}

/** The block definition problem (buildSite `siteBlocks.problem`), if any, and the other problems. */
export function devSiteIssues(code: SiteCode): { problem: string | undefined; otherIssues: Issue[] } {
  const blockIssues = code.issues.filter((issue) => !NOT_DEFINITIONS.has(issue.code));
  const otherIssues = code.issues.filter((issue) => NOT_DEFINITIONS.has(issue.code));
  const shown = blockIssues.map(shownIssue).join(' ');
  const problem = blockIssues.length > 0 ? `Block definitions are invalid: ${shown}` : undefined;
  return { problem, otherIssues };
}

/**
 * The site with the components its pages use but the descriptor does not declare well enough, as `page check`
 * reports them (`embed` with its player needs "js": true). Shown only: the page is still served, without them.
 */
export async function withUsedComponents(cwd: string, site: SiteResult): Promise<SiteResult> {
  const used = await checkUsedComponents({ cwd, pages: site.pages });
  if (used.length === 0) return site;
  return { ...site, diagnostics: [...site.diagnostics, ...used].sort(compareDiagnostics) };
}
