// The `select` of `channels.publish` and `channels.changes`, resolved against the site's pages: the named
// pages as they are (the caller chose them, as with `pages`), and in each named folder, at every depth,
// the pages that differ from live, unless a nearer folder around them is in `excludeFolders`; then
// `exclude` is taken out. A shared part (header or footer) in a named folder is a page like the others
// there, as in the admin's tree. The answer is in path order.
import { refusal } from '../errors.js';
import { type FolderIndex, ROOT, parentOf } from './folders.js';
import { type PageRow, byKey } from './page-rows.js';
import type { Select } from './schemas.js';
import type { PagesView } from './view.js';

/** Every page in `folder` and its subfolders. */
function* rowsWithin(folders: FolderIndex, folder: string): Generator<PageRow> {
  const node = folders.get(folder);
  if (!node) return;
  yield* node.pages;
  for (const child of node.folders) yield* rowsWithin(folders, child);
}

function namedPages(view: PagesView, ids: readonly string[]): PageRow[] {
  return ids.map((id) => {
    const row = view.previewPages.get(id);
    if (!row) throw refusal('PAGE_NOT_IN_PREVIEW', 'invalid', 'A selected page is not in this preview.');
    return row;
  });
}

function knownFolders(view: PagesView, folders: readonly string[]): void {
  for (const folder of folders) {
    if (!view.folders.has(folder))
      throw refusal('FOLDER_UNKNOWN', 'not_found', 'There is no such folder in this preview.');
  }
}

/** Whether the nearest named folder around `row` (its own folder first, then up) takes it in. */
function takenIn(row: PageRow, rules: ReadonlyMap<string, boolean>): boolean {
  for (let folder = row.folder; ; folder = parentOf(folder)) {
    const rule = rules.get(folder);
    if (rule !== undefined) return rule;
    if (folder === ROOT) return false;
  }
}

function folderPages(view: PagesView, select: Select): PageRow[] {
  const folders = select.folders ?? [];
  const excluded = select.excludeFolders ?? [];
  knownFolders(view, [...folders, ...excluded]);
  const rules = new Map<string, boolean>(excluded.map((folder) => [folder, false]));
  for (const folder of folders) rules.set(folder, true);
  const rows: PageRow[] = [];
  for (const folder of folders) {
    for (const row of rowsWithin(view.folders, folder)) if (row.publishable && takenIn(row, rules)) rows.push(row);
  }
  return rows;
}

/** The pages `select` names in `view`, maybe none; refused when a page or folder is unknown. */
export function selectedRows(view: PagesView, select: Select): PageRow[] {
  const excluded = new Set(select.exclude ?? []);
  const chosen = new Map<string, PageRow>();
  const named = [...namedPages(view, select.pages ?? []), ...folderPages(view, select)];
  for (const row of named) if (!excluded.has(row.id)) chosen.set(row.id, row);
  return [...chosen.values()].sort(byKey);
}

/** The pages a publication of `select` puts live; refused when there are none. */
export function resolveSelect(view: PagesView, select: Select): PageRow[] {
  const rows = selectedRows(view, select);
  if (rows.length === 0) throw refusal('NOTHING_SELECTED', 'refused', 'The selection holds no page to publish.');
  return rows;
}
