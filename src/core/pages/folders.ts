// The folders of a site's pages, by path segment, as the admin's tree groups them
// (admin-ui/src/screens/pages/tree.ts): `/lessons/ge/signs/ru` is in `/lessons/ge/signs`. A page whose
// path is also the folder of other pages is that folder's own page (its index), listed first in it.
// Each folder counts the pages beneath it at every depth, so a summary is right before it is opened.
import type { PageRow } from './page-rows.js';

export interface FolderSummary {
  path: string;
  /** Its last path segment. */
  label: string;
  /** Pages beneath it, at every depth. */
  pages: number;
  /** Of those, the ones that differ from live (what a selection of this folder publishes). */
  toPublish: number;
  /** Of those, the ones live does not have yet. */
  notLive: number;
  /** Of those, the ones whose source changed after the preview was built. */
  edited: number;
  /** Of those, the ones whose data from collections changed since their preview. */
  dataUpdated: number;
  /** What it holds directly: subfolders and pages (its own page included). */
  children: { folders: number; pages: number };
}

export interface FolderNode {
  summary: FolderSummary;
  /** Paths of its subfolders, sorted. */
  folders: string[];
  /** Its pages, its own page first, then by path. */
  pages: PageRow[];
}

export type FolderIndex = ReadonlyMap<string, FolderNode>;

export const ROOT = '/';

export function parentOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? ROOT : path.slice(0, cut);
}

/** The folders above `folder`, nearest first, up to (not including) the root. */
export function ancestorsOf(folder: string): string[] {
  const out: string[] = [];
  for (let path = folder; path !== ROOT; path = parentOf(path)) out.push(path);
  return out;
}

const labelOf = (path: string): string => (path === ROOT ? ROOT : path.slice(path.lastIndexOf('/') + 1));

function emptyNode(path: string): FolderNode {
  const summary = {
    path,
    label: labelOf(path),
    pages: 0,
    toPublish: 0,
    notLive: 0,
    edited: 0,
    dataUpdated: 0,
    children: { folders: 0, pages: 0 },
  };
  return { summary, folders: [], pages: [] };
}

/**
 * The folder that each of these pages is listed in, by its path. Every proper prefix of a page path is a folder, and a
 * page at the path of a folder is in it.
 */
export function listedIn(pages: readonly { path: string }[]): (path: string) => string {
  const folders = new Set<string>();
  for (const page of pages) for (let at = parentOf(page.path); at !== ROOT; at = parentOf(at)) folders.add(at);
  return (path) => (folders.has(path) ? path : parentOf(path));
}

function nodeAt(index: Map<string, FolderNode>, path: string): FolderNode {
  const known = index.get(path);
  if (known) return known;
  const node = emptyNode(path);
  index.set(path, node);
  nodeAt(index, parentOf(path)).folders.push(path);
  return node;
}

function count(summary: FolderSummary, row: PageRow): void {
  summary.pages += 1;
  if (row.publishable) summary.toPublish += 1;
  if (row.status === 'new') summary.notLive += 1;
  if (row.edited) summary.edited += 1;
  if (row.dataUpdated) summary.dataUpdated += 1;
}

function finish(node: FolderNode): void {
  node.folders.sort();
  node.summary.children = { folders: node.folders.length, pages: node.pages.length };
}

/**
 * The folders of `rows` (sorted by path), each row's `folder` set. Sorted rows keep a folder's own page
 * first: its path is a prefix of every other path in the folder.
 */
export function buildFolders(rows: readonly PageRow[]): FolderIndex {
  const folderOf = listedIn(rows);
  const index = new Map<string, FolderNode>([[ROOT, emptyNode(ROOT)]]);
  for (const row of rows) {
    row.folder = folderOf(row.path);
    nodeAt(index, row.folder).pages.push(row);
    count(index.get(ROOT)!.summary, row);
    for (const path of ancestorsOf(row.folder)) count(index.get(path)!.summary, row);
  }
  for (const node of index.values()) finish(node);
  return index;
}

/** Whether `path` is `folder` or beneath it. */
export function isWithin(path: string, folder: string): boolean {
  return folder === ROOT || path === folder || path.startsWith(`${folder}/`);
}
