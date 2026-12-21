// The Pages tree as far as it is loaded (docs/contracts/pages-api.md): each folder's summary, and for the
// folders read so far their subfolders and pages. The first answer of `/` also knows the pages that need
// attention and the folders above them: those folders are «partial» (only those pages are known) and open
// on arrival. The rows on screen are derived from it (visibleRows). Pure: test/admin-ui/tree-model.test.js.
import type { FolderSummary, PageAnswer, PagesSearch, PagesTree } from '../../api/pages-types';
import { ROOT, isWithin, parentOf } from './select-rules';

export interface FolderEntry {
  /** Its subfolders' paths, sorted. */
  folders: string[];
  /** Its pages read so far: its own page first, then by path. */
  pages: PageAnswer[];
  /** More pages to read (pages.tree cursor). */
  cursor: string | null;
  /** Only the pages that need attention are known; the rest is not read yet. */
  partial: boolean;
}

export interface TreeData {
  summaries: ReadonlyMap<string, FolderSummary>;
  entries: ReadonlyMap<string, FolderEntry>;
}

export const emptyTree = (): TreeData => ({ summaries: new Map(), entries: new Map() });

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function withSummaries(summaries: ReadonlyMap<string, FolderSummary>, list: readonly FolderSummary[]) {
  const next = new Map(summaries);
  for (const summary of list) next.set(summary.path, summary);
  return next;
}

/** A folder's own page first, then by path (as the server lists them). */
function ordered(folder: string, pages: readonly PageAnswer[]): PageAnswer[] {
  const unique = [...new Map(pages.map((page) => [page.id, page])).values()];
  return unique.sort((a, b) => (a.path === folder ? -1 : b.path === folder ? 1 : byPath(a, b)));
}

/** Folders and pages grouped under the folder that holds them; folders as given, pages by `folder`. */
function partialEntries(folders: readonly FolderSummary[], pages: readonly PageAnswer[]) {
  const entries = new Map<string, FolderEntry>();
  const entry = (path: string) => {
    const known = entries.get(path) ?? { folders: [], pages: [], cursor: null, partial: true };
    entries.set(path, known);
    return known;
  };
  for (const folder of [...folders].sort(byPath)) {
    entry(folder.path);
    if (folder.path !== ROOT) entry(parentOf(folder.path)).folders.push(folder.path);
  }
  for (const page of pages) entry(page.folder).pages.push(page);
  for (const [path, known] of entries) known.pages = ordered(path, known.pages);
  return entries;
}

/** The first answer of `/`: the top level, and the branches that need attention (partial, open). */
export function rootData(answer: PagesTree): { data: TreeData; open: Set<string> } {
  const attention = answer.attention ?? { total: 0, pages: [], folders: [] };
  const entries = partialEntries(attention.folders, attention.pages);
  const rootPages = [...answer.pages, ...(entries.get(ROOT)?.pages ?? [])];
  entries.set(ROOT, {
    folders: answer.folders.map((f) => f.path),
    pages: ordered(ROOT, rootPages),
    cursor: answer.cursor,
    partial: false,
  });
  const summaries = withSummaries(new Map(), [answer.folder, ...answer.folders, ...attention.folders]);
  const open = new Set(attention.folders.map((folder) => folder.path));
  return { data: { summaries, entries }, open };
}

/** One folder read (or its next page of pages): what was known beneath it stays. */
export function withFolder(data: TreeData, answer: PagesTree, append: boolean): TreeData {
  const path = answer.folder.path;
  const before = data.entries.get(path);
  const pages = append && before ? [...before.pages, ...answer.pages] : answer.pages;
  const entries = new Map(data.entries);
  entries.set(path, {
    folders: answer.folders.map((f) => f.path),
    pages: ordered(path, pages),
    cursor: answer.cursor,
    partial: false,
  });
  return { summaries: withSummaries(data.summaries, [answer.folder, ...answer.folders]), entries };
}

/** A search answer: the matches under the folders above them, every branch known as far as the matches go. */
export function searchData(answer: PagesSearch, root: FolderSummary | undefined): TreeData {
  const entries = partialEntries(answer.folders, answer.pages);
  const top = entries.get(ROOT) ?? { folders: [], pages: [], cursor: null, partial: true };
  const tops = answer.folders.filter((f) => parentOf(f.path) === ROOT).map((f) => f.path);
  entries.set(ROOT, { ...top, folders: [...new Set([...top.folders, ...tops])].sort() });
  for (const entry of entries.values()) entry.partial = false;
  return { summaries: withSummaries(new Map(), root ? [root, ...answer.folders] : answer.folders), entries };
}

/** The folders of a page list (Expand all: pages.list of a whole site), counted as the server counts them. */
export function listData(pages: readonly PageAnswer[]): TreeData {
  const paths = new Set<string>([ROOT]);
  for (const page of pages) for (let f = page.folder; f !== ROOT; f = parentOf(f)) paths.add(f);
  const summaries = new Map<string, FolderSummary>();
  for (const path of paths) summaries.set(path, blankSummary(path));
  for (const page of pages) count(summaries, page);
  const folders = [...paths].filter((p) => p !== ROOT).map((p) => summaries.get(p) as FolderSummary);
  const entries = partialEntries(folders, pages);
  for (const [path, entry] of entries) {
    entry.partial = false;
    const summary = summaries.get(path);
    if (summary) summary.children = { folders: entry.folders.length, pages: entry.pages.length };
  }
  return { summaries, entries };
}

function blankSummary(path: string): FolderSummary {
  const label = path === ROOT ? ROOT : path.slice(path.lastIndexOf('/') + 1);
  const counts = { pages: 0, toPublish: 0, notLive: 0, edited: 0, dataUpdated: 0 };
  return { path, label, ...counts, children: { folders: 0, pages: 0 } };
}

function count(summaries: Map<string, FolderSummary>, page: PageAnswer) {
  for (let folder = page.folder; ; folder = parentOf(folder)) {
    const summary = summaries.get(folder);
    if (summary) {
      summary.pages += 1;
      if (page.publishable) summary.toPublish += 1;
      if (page.status === 'new') summary.notLive += 1;
      if (page.edited) summary.edited += 1;
      if (page.dataUpdated) summary.dataUpdated += 1;
    }
    if (folder === ROOT) return;
  }
}

// ---------------------------------------------------------------- rows

export type Row =
  | { kind: 'page'; key: string; depth: number; page: PageAnswer; top: boolean }
  | {
      kind: 'folder';
      key: string;
      depth: number;
      path: string;
      /** Its name; a single-child chain folds into one row («appendix/forms»). */
      label: string;
      summary: FolderSummary;
      open: boolean;
      /** Pages known beneath it while it is partial; null when it is read. */
      known: number | null;
      loading: boolean;
    }
  | { kind: 'more'; key: string; depth: number; folder: string; label: string }
  | { kind: 'skeleton'; key: string; depth: number }
  | { kind: 'error'; key: string; depth: number; folder: string; label: string; message: string };

export interface RowState {
  open: ReadonlySet<string>;
  loading: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
}

/** The end of a single-child chain that starts at `path`, and its folded label. */
function folded(data: TreeData, path: string): { path: string; label: string } {
  let end = path;
  let label = data.summaries.get(path)?.label ?? path;
  for (;;) {
    const entry = data.entries.get(end);
    const summary = data.summaries.get(end);
    const chain = entry && entry.folders.length === 1 && entry.pages.length === 0;
    if (!chain || summary?.children.folders !== 1 || summary.children.pages !== 0) return { path: end, label };
    end = entry.folders[0] as string;
    label = `${label}/${data.summaries.get(end)?.label ?? end}`;
  }
}

/** Pages known beneath a folder (its partial branches included). */
function knownPages(data: TreeData, path: string): number {
  let total = 0;
  for (const [folder, entry] of data.entries) if (isWithin(folder, path)) total += entry.pages.length;
  return total;
}

/** The rows on screen: every open folder's subfolders and pages, in order, with placeholders. */
export function visibleRows(data: TreeData, state: RowState): Row[] {
  const rows: Row[] = [];
  const walk = (path: string, depth: number) => {
    const entry = data.entries.get(path);
    if (!entry) return;
    for (const page of entry.pages) {
      rows.push({ kind: 'page', key: `page:${page.id}`, depth, page, top: path === ROOT });
    }
    for (const child of entry.folders) folderRows(child, depth);
    if (entry.cursor) {
      const label = data.summaries.get(path)?.label ?? path;
      rows.push({ kind: 'more', key: `more:${path}`, depth, folder: path, label });
    }
  };
  const folderRows = (start: string, depth: number) => {
    const { path, label } = folded(data, start);
    const summary = data.summaries.get(path) ?? data.summaries.get(start);
    if (!summary) return;
    const entry = data.entries.get(path);
    const open = state.open.has(path);
    const loading = state.loading.has(path);
    const counted = entry?.partial ? knownPages(data, path) : null;
    const known = counted !== null && counted < summary.pages ? counted : null;
    rows.push({ kind: 'folder', key: `folder:${path}`, depth, path, label, summary, open, known, loading });
    if (!open) return;
    const error = state.errors.get(path);
    if (error)
      rows.push({ kind: 'error', key: `error:${path}`, depth: depth + 1, folder: path, label, message: error });
    else if (loading && !entry) skeletons(rows, path, depth + 1, summary);
    walk(path, depth + 1);
  };
  walk(ROOT, 0);
  return rows;
}

function skeletons(rows: Row[], path: string, depth: number, summary: FolderSummary) {
  const count = Math.min(3, Math.max(1, summary.children.folders + summary.children.pages));
  for (let i = 0; i < count; i += 1) rows.push({ kind: 'skeleton', key: `skeleton:${path}:${i}`, depth });
}

/** Every folder path the data knows (Collapse all closes them, Expand all opens them). */
export const knownFolders = (data: TreeData): string[] => [...data.entries.keys()].filter((path) => path !== ROOT);
