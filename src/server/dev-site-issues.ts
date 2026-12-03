// The site code problems of a dev rebuild (server.ts loadSite): block definition problems refuse the
// blocks of every page; the other problems (templates, settings, references…) are only shown.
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
