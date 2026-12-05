// Which rows the Pages list shows for its view, filter, source and search (all read on the server). Pure:
// test/admin-ui/tree-model.test.js covers it with the tree model.
import type { FolderSummary, PageAnswer } from '../../api/pages-types';
import { type Row, type RowState, type TreeData, knownFolders, listData, searchData, visibleRows } from './tree-model';
import type { ListState, PagesQuery, SearchState } from './use-pages-data';

export interface SheetRows {
  rows: Row[];
  /** A tree (folders with levels) or a flat list. */
  inTree: boolean;
  /** Rows come from the paged flat list (more can be read). */
  paged: boolean;
}

const flat = (pages: readonly PageAnswer[]): Row[] =>
  pages.map((page) => ({ kind: 'page', key: `page:${page.id}`, depth: 0, page, top: true }));

/** Pages grouped by folder with every folder open (a filtered list or a search shown as a tree). */
function grouped(data: TreeData): Row[] {
  const open = new Set(knownFolders(data));
  return visibleRows(data, { open, loading: new Set(), errors: new Map() });
}

export interface SheetInput {
  query: PagesQuery;
  tree: { data: TreeData } & RowState;
  list: ListState;
  search: SearchState;
  root: FolderSummary | undefined;
}

export function sheetRows({ query, tree, list, search, root }: SheetInput): SheetRows {
  const inTree = query.view === 'tree';
  if (query.query.trim() !== '') {
    const pages = search.answer?.pages ?? [];
    if (!inTree || !search.answer) return { rows: flat(pages), inTree: false, paged: false };
    return { rows: grouped(searchData(search.answer, root)), inTree, paged: false };
  }
  const filtered = query.filter === 'toPublish' || query.source !== '';
  if (!inTree) return { rows: flat(list.pages), inTree: false, paged: true };
  if (filtered) return { rows: grouped(listData(list.pages)), inTree, paged: true };
  return { rows: visibleRows(tree.data, tree), inTree, paged: false };
}
