// The drafts of pictures that the working pages use (docs/contracts/media-catalog.md §6.3), told where the author
// looks: a line for each in the terminal, and a small list in the corner of the pages of `foliwake dev`. Only the dev
// server's own HTML has the list; a page body, a preview and a release never do. It stands in a shadow tree, so the
// styles of the site do not reach it and the page's own layout does not change.
import type { DraftUse, LocalAssets } from '../catalog/index.js';
import type { SiteResult } from '../content/index.js';
import { escapeHtml } from './html.js';

interface Built {
  site: SiteResult;
  assets: LocalAssets | null;
}

/** A draft as it is told: with the pages that name it, by their paths, or their files when they have none. */
interface DraftRow extends DraftUse {
  pages: string[];
}

/** The drafts to tell of. A file that is the picture the catalog shows is no draft any more. */
function rowsOf({ site, assets }: Built): DraftRow[] {
  const drafts = (assets?.draftsInUse() ?? []).filter(({ state }) => state !== 'current');
  return drafts.map((draft) => {
    const pages = site.pages.filter(({ source }) => draft.sources.has(source));
    return { ...draft, pages: pages.map((page) => page.path ?? page.source).sort() };
  });
}

const count = (rows: readonly DraftRow[]): string => `${rows.length} draft picture${rows.length === 1 ? '' : 's'}`;

/** What follows the name: the state, and for an invalid draft what to do. */
const stateText = ({ state, says, fix }: DraftRow): string => (state === 'invalid' ? `invalid: ${says} ${fix}` : says);

/** Logs the drafts in use whenever they, their states or their pages change; nothing while there never was one. */
export function createDraftReporter(
  log: (text: string) => void,
): (site: SiteResult, assets: LocalAssets | null) => void {
  let last = '';
  return (site, assets) => {
    const rows = rowsOf({ site, assets });
    const lines = rows.map((row) => `  asset:${row.name} ${stateText(row)} (${row.file}; on ${row.pages.join(', ')})`);
    const report = lines.join('\n');
    if (report === last) return;
    last = report;
    log(rows.length === 0 ? 'no draft pictures in use' : `${count(rows)} in use:\n${report}`);
  };
}

const STYLE = `
  details { position: fixed; left: 8px; bottom: 8px; z-index: 2147483646; box-sizing: border-box;
    max-width: min(40rem, calc(100vw - 16px)); max-height: 50vh; overflow: auto; padding: 6px 10px;
    background: #fffaf0; color: #1b1b1b; border: 1px solid #a15c00; border-left-width: 4px;
    font: 14px/1.45 system-ui, sans-serif; }
  details.invalid { background: #fff5f5; border-color: #b00020; }
  summary { cursor: pointer; font-weight: 600; }
  ul { margin: 6px 0 0; padding-left: 20px; }
  li { margin: 0 0 6px; }
  code { font: 13px ui-monospace, Menlo, monospace; overflow-wrap: anywhere; }
  a { color: #0b4f9e; }
  @media print { details { display: none; } }
`;

const pageLink = (page: string): string =>
  page.startsWith('/') ? `<a href="${escapeHtml(page)}">${escapeHtml(page)}</a>` : escapeHtml(page);

const rowHtml = (row: DraftRow): string =>
  `<li data-draft-state="${row.state}"><code>asset:${escapeHtml(row.name)}</code> ${escapeHtml(stateText(row))}` +
  `<br><code>${escapeHtml(row.file)}</code>, on ${row.pages.map(pageLink).join(', ')}</li>`;

function listHtml(rows: readonly DraftRow[], pagePath: string | undefined): string {
  const here = rows.filter(({ pages }) => pagePath !== undefined && pages.includes(pagePath));
  const bad = rows.filter(({ state }) => state === 'invalid');
  const parts = [
    count(rows),
    ...(pagePath === undefined ? [] : [`${here.length} on this page`]),
    ...(bad.length === 0 ? [] : [`${bad.length} invalid`]),
  ];
  const className = bad.length > 0 ? ' class="invalid"' : '';
  const others = rows.filter((row) => !here.includes(row));
  return (
    `<div data-foliwake-dev-drafts style="all: initial; position: fixed"><template shadowrootmode="open"><style>${STYLE}</style>` +
    `<details${className}><summary>${escapeHtml(parts.join(', '))}</summary>` +
    `<ul>${[...here, ...others].map(rowHtml).join('')}</ul></details></template></div>\n`
  );
}

/** An HTML document of the dev server with the list of the drafts in use, when there are any. */
export function withDrafts(html: string, built: Built, pagePath?: string): string {
  const rows = rowsOf(built);
  const end = html.lastIndexOf('</body>');
  if (rows.length === 0 || end === -1) return html;
  return html.slice(0, end) + listHtml(rows, pagePath) + html.slice(end);
}
