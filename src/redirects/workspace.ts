import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { siteReading } from '../collections/reading.js';
import { folderTables } from '../collections/table-source.js';
import { makeDiagnostic, type Diagnostic } from '../content/diagnostics.js';
import type { PageResult } from '../content/page.js';
import type { SiteCode } from '../content/site-code.js';
import type { Site } from '../sites/config.js';
import { compileRedirects } from './compile.js';
import { readRedirects } from './read.js';
import type { Position, Problem } from './rows.js';

function label(at: Position) {
  return at.source + '/' + at.path + (at.tab === null ? '' : ' (' + at.tab + ')');
}

function diagnostic(problem: Problem): Diagnostic {
  const { at, code, column, related, fix } = problem;
  const also = related ? ` See ${label(related)}, row ${related.row}.` : '';
  const message = `Redirects${column ? ', ' + column : ''}. ${fix}${also}`;
  // Problems belong to the table and must not stop a page check used as a publication gate.
  return {
    ...makeDiagnostic({ code, file: label(at), line: at.row, field: column, message, fix }),
    severity: 'warning',
  };
}

export async function workspaceRedirects(site: Site, folder: string | null, code: SiteCode, pages: PageResult[]) {
  if (!code.redirects) return [];
  const reading = siteReading(site);
  if (folder !== null) reading.tables = () => folderTables(folder);
  const input = await readRedirects(code.redirects, reading, null);
  const entries = Object.fromEntries(pages.map((page) => [page.path ?? '', { metadata: { fields: page.fields } }]));
  const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(code.chrome, entries) };
  const result = compileRedirects(input, paths);
  return [...result.errors, ...result.omitted, ...result.notes].map(diagnostic);
}
