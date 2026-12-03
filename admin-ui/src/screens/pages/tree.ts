// Pages › Tree view (owner request and decisions 2026-11-16): the listed pages grouped by the segments
// of their path (`/lessons/ge/<topic>/<lesson>/<lang>`), folders collapsible, each folder with its
// counts and a tri-state checkbox over the publishable pages beneath it. Folders are labelled exactly
// by their segment and leaves by their last segment (the page title is a tooltip and in the drawer);
// only folders holding changed pages or edits newer in the source start open. Pure (type imports only), so grouping,
// selection and filtering are tested directly (test/admin-ui/page-tree.test.js).
//
// The tree is built from the pages the filters show (the same list the List view shows), so search,
// status, folder and source filters apply to both views. While a search is typed, the folders that
// hold a match are kept open. Selection is the same explicit list of page IDs as in the List view.
import type { PendingChange, ReleasePage } from '../../api/types';

export interface FolderNode {
  kind: 'folder';
  /** The folder's path, e.g. `/lessons/ge` (the key of its open/closed state). */
  path: string;
  /** Exactly its last path segment. */
  label: string;
  depth: number;
  /** The page whose path is the folder's own path (its index page), listed first among its children. */
  index: ReleasePage | null;
  children: TreeNode[];
  /** Pages beneath it (all depths), changed against live (selectable), and with an edit waiting in the source. */
  counts: { pages: number; changed: number; pending: number };
  /** IDs of the publishable pages beneath it (the folder checkbox selects exactly these). */
  selectable: string[];
}

export interface PageNode {
  kind: 'page';
  path: string;
  depth: number;
  page: ReleasePage;
  /** The row's name: the page's last path segment (`/` for the site's home page). */
  label: string;
}

export type TreeNode = FolderNode | PageNode;

/** The path a page is filed under: its preview path, else (live only) its live path. */
export const pagePathOf = (page: Pick<ReleasePage, 'path' | 'previewPath' | 'livePath'>): string => page.previewPath ?? page.path ?? page.livePath ?? '/';

const segmentsOf = (p: string): string[] => p.split('/').filter(Boolean);

const byName = (a: TreeNode, b: TreeNode): number => {
  // Folders first, then pages; each by path.
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
};

/**
 * The tree of `pages` (already filtered). The root is the site (`/`); the root's own index page (path
 * `/`) is a page at depth 0. `pending`: page ID → its waiting edit (folder counts).
 */
export function buildTree(pages: readonly ReleasePage[], pending: ReadonlyMap<string, unknown> = new Map()): FolderNode {
  const root: FolderNode = { kind: 'folder', path: '/', label: '/', depth: -1, index: null, children: [], counts: { pages: 0, changed: 0, pending: 0 }, selectable: [] };
  const folders = new Map<string, FolderNode>([['/', root]]);
  const folderAt = (segments: string[]): FolderNode => {
    const path = `/${segments.join('/')}`;
    const known = folders.get(segments.length ? path : '/');
    if (known) return known;
    const parent = folderAt(segments.slice(0, -1));
    const node: FolderNode = { kind: 'folder', path, label: segments[segments.length - 1] ?? path, depth: segments.length - 1, index: null, children: [], counts: { pages: 0, changed: 0, pending: 0 }, selectable: [] };
    parent.children.push(node);
    folders.set(path, node);
    return node;
  };
  const leaves: Array<{ page: ReleasePage; segments: string[] }> = pages.map((page) => ({ page, segments: segmentsOf(pagePathOf(page)) }));
  // A page whose path is also a folder of another page is that folder's index page.
  const prefixes = new Set<string>();
  for (const { segments } of leaves) for (let i = 1; i < segments.length; i += 1) prefixes.add(`/${segments.slice(0, i).join('/')}`);
  for (const { page, segments } of leaves) {
    const path = `/${segments.join('/')}`;
    if (segments.length > 0 && prefixes.has(path)) {
      const folder = folderAt(segments);
      if (folder.index === null) {
        folder.index = page;
        folder.children.push({ kind: 'page', path, depth: folder.depth + 1, page, label: segments[segments.length - 1] ?? '/' });
        continue;
      }
    }
    const parent = folderAt(segments.slice(0, -1));
    parent.children.push({ kind: 'page', path, depth: parent.depth + 1, page, label: segments[segments.length - 1] ?? '/' });
  }
  // Counts bottom-up; children ordered (the index page first).
  const finish = (folder: FolderNode): void => {
    folder.children.sort((a, b) => (a.kind === 'page' && a.page === folder.index ? -1 : b.kind === 'page' && b.page === folder.index ? 1 : byName(a, b)));
    for (const child of folder.children) {
      if (child.kind === 'folder') {
        finish(child);
        folder.counts.pages += child.counts.pages;
        folder.counts.changed += child.counts.changed;
        folder.counts.pending += child.counts.pending;
        folder.selectable.push(...child.selectable);
      } else {
        folder.counts.pages += 1;
        if (child.page.selectable) {
          folder.counts.changed += 1;
          folder.selectable.push(child.page.pageId);
        }
        if (pending.has(child.page.pageId)) folder.counts.pending += 1;
      }
    }
  };
  finish(root);
  return root;
}

/** One visible row of the tree grid. */
export interface TreeRow {
  node: TreeNode;
  /** aria-level (1-based). */
  level: number;
  /** aria-posinset / aria-setsize among its siblings. */
  position: number;
  size: number;
  /** The row's parent folder path (null at the top level). */
  parent: string | null;
}

/** The rows shown: every node whose ancestors are all open (the root itself is not a row). */
export function visibleRows(root: FolderNode, open: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (folder: FolderNode, level: number, parent: string | null): void => {
    folder.children.forEach((node, i) => {
      rows.push({ node, level, position: i + 1, size: folder.children.length, parent });
      if (node.kind === 'folder' && open.has(node.path)) walk(node, level + 1, node.path);
    });
  };
  walk(root, 1, null);
  return rows;
}

/** Every folder path of the tree (Expand all). */
export function folderPaths(root: FolderNode): string[] {
  const out: string[] = [];
  const walk = (folder: FolderNode): void => {
    for (const child of folder.children) {
      if (child.kind !== 'folder') continue;
      out.push(child.path);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/** The folders a search keeps open: every folder that holds a listed page (the tree is built from the matches). */
export function openForMatches(root: FolderNode): Set<string> {
  return new Set(folderPaths(root));
}

/** The folders open at first: those holding a changed or new page, or an edit newer in the source; the rest closed. */
export function defaultOpen(root: FolderNode): Set<string> {
  const out = new Set<string>();
  const walk = (folder: FolderNode): void => {
    for (const child of folder.children) {
      if (child.kind !== 'folder') continue;
      if (child.counts.changed > 0 || child.counts.pending > 0) out.add(child.path);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/** A folder checkbox: none, some or all of its publishable pages are selected (none when it has none). */
export function folderState(folder: Pick<FolderNode, 'selectable'>, selected: ReadonlySet<string> | readonly string[]): 'none' | 'some' | 'all' {
  const has = Array.isArray(selected) ? (id: string) => selected.includes(id) : (id: string) => (selected as ReadonlySet<string>).has(id);
  const count = folder.selectable.filter(has).length;
  return count === 0 ? 'none' : count === folder.selectable.length ? 'all' : 'some';
}

/** Ticks every publishable page beneath the folder, or, when all are ticked, unticks them; other selections stay. */
export function toggleFolder(folder: Pick<FolderNode, 'selectable'>, selected: readonly string[]): string[] {
  if (folder.selectable.length === 0) return [...selected];
  if (folderState(folder, selected) === 'all') {
    const drop = new Set(folder.selectable);
    return selected.filter((id) => !drop.has(id));
  }
  const have = new Set(selected);
  return [...selected, ...folder.selectable.filter((id) => !have.has(id))];
}

/** «12 pages · 3 changed · 1 newer in Drive» (zero parts after the first left out). */
export function folderSummary(counts: FolderNode['counts'], sourceShort: string): string {
  const parts = [`${counts.pages} ${counts.pages === 1 ? 'page' : 'pages'}`];
  if (counts.changed) parts.push(`${counts.changed} changed`);
  if (counts.pending) parts.push(`${counts.pending} newer in ${sourceShort}`);
  return parts.join(' · ');
}

/** The default view of a site: Tree for more than 50 pages, else List. */
export const defaultView = (pageCount: number): 'list' | 'tree' => (pageCount > 50 ? 'tree' : 'list');

/** Re-exported for the row component's types. */
export type { PendingChange };
