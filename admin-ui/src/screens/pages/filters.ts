// Pages: the rows (sorted, filtered) and the List | Tree choice remembered per site. Filtering never changes
// the selection. Pure apart from the remembered choice: test/admin-ui/page-filters.test.js runs it in node.
import type { ReleasePage } from '../../api/types';
import { foldersOf, inFolder } from '../../../../src/sites/folders';

const VIEW_KEY = (siteId: string) => `foliwake:pages-view:${siteId}`;

/** The view chosen for a site in this browser (null: none, or storage unavailable). */
export function readViewChoice(siteId: string): 'list' | 'tree' | null {
  try {
    const value = window.localStorage.getItem(VIEW_KEY(siteId));
    return value === 'list' || value === 'tree' ? value : null;
  } catch {
    return null;
  }
}

export function writeViewChoice(siteId: string, mode: 'list' | 'tree'): void {
  try {
    window.localStorage.setItem(VIEW_KEY(siteId), mode);
  } catch {
    // Storage blocked (private window, policy): the choice lasts for this visit only.
  }
}

/** The filters of the list; the search ignores case and matches the title, the path or the live path. */
export interface PageFilter {
  query: string;
  statusFilter: 'changed' | 'all';
  sourceFilter: string;
  folderFilter: string;
}

/** Changed (selectable) pages first, so they stay easy to find with All pages shown; then by path. */
export function sortedPages(pages: readonly ReleasePage[]): ReleasePage[] {
  return [...pages].sort(
    (a, b) => Number(b.selectable) - Number(a.selectable) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

/** The folders of the pages, by their preview and live paths. */
export function pageFolders(pages: readonly ReleasePage[]): string[] {
  return foldersOf(pages.flatMap((p) => [p.path, ...(p.livePath ? [p.livePath] : [])]));
}

/** The sources that have pages, by name. */
export function sourcesWithPages(pages: readonly ReleasePage[], sourceName: (id: string) => string): string[] {
  return [...new Set(pages.map((p) => p.source).filter((s): s is string => Boolean(s)))].sort((a, b) =>
    sourceName(a).localeCompare(sourceName(b)),
  );
}

/** The shown rows, and whether an empty list means "nothing differs from live" rather than "no match". */
export function filterPages(
  pages: readonly ReleasePage[],
  { query, statusFilter, sourceFilter, folderFilter }: PageFilter,
) {
  const needle = query.trim().toLowerCase();
  const visible = pages.filter(
    (p) =>
      (statusFilter === 'all' || p.selectable) &&
      (!sourceFilter || p.source === sourceFilter) &&
      (!folderFilter ||
        inFolder(p.path, folderFilter) ||
        (p.livePath !== null && inFolder(p.livePath, folderFilter))) &&
      (!needle || [p.title ?? '', p.path, p.livePath ?? ''].some((text) => text.toLowerCase().includes(needle))),
  );
  const visibleIds = new Set(visible.map((p) => p.pageId));
  /** An empty list with no filter but «Changed pages»: nothing differs from live (a good state), else no match. */
  const nothingDiffers = statusFilter === 'changed' && !needle && !sourceFilter && !folderFilter;
  return { needle, visible, visibleIds, nothingDiffers };
}
