// Pages › Tree view: the pages the filters show, grouped by path segments (tree.ts). Leaf rows are the
// List view's page rows (status, pending badge, links, the drawer on click); folder rows carry their
// counts and a tri-state checkbox over the publishable pages beneath them. Folders are named by their
// path segment, leaves by their last segment (title as tooltip); folders with changed pages or edits
// newer in the source start open.
//
// Accessibility: an ARIA treegrid (WAI-ARIA APG «Treegrid»), not a table with expandable rows. The
// rows have several columns (status, source, links) like the List view's table, and a treegrid keeps
// those column semantics while also exposing each row's level, position and open/closed state
// (aria-level / aria-posinset / aria-setsize / aria-expanded), which a plain table cannot; a screen
// reader announces «level 3, 2 of 5, collapsed». Keyboard: one row is in the Tab order (roving
// tabindex); ↑/↓ move between rows, → opens a folder (or moves to its first child), ← closes it (or
// moves to the parent), Home/End jump to the first/last row, Enter opens a folder or a page, Space ticks
// the row's checkbox. The controls inside a row (checkbox, page button, links) stay reachable by Tab.
//
// ~1,000 pages: only rows of open folders are rendered; the tree and the rows are memoised on the
// listed pages and the open folders; no per-row effects.
import { ChevronRight, Folder, FolderOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import type { PendingChange, ReleasePage } from '../../api/types';
import { PageRow } from './PageTable';
import { type FolderNode, type TreeRow, buildTree, defaultOpen, folderPaths, folderState, folderSummary, openForMatches, toggleFolder, visibleRows } from './tree';

import { Checkbox } from '@/components/ui/checkbox';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function TriState({ state, label, onChange, disabled }: { state: 'none' | 'some' | 'all'; label: string; onChange: () => void; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some';
  }, [state]);
  return <Checkbox ref={ref} aria-label={label} checked={state === 'all'} aria-checked={state === 'some' ? 'mixed' : state === 'all'} disabled={disabled} onChange={onChange} />;
}

/** The tree's column headings (those of the List view's table, without its select-all box). */
function TreeHeader() {
  return (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        <TableHead className="w-10 pl-4">
          <span className="sr-only">Select</span>
        </TableHead>
        <TableHead>Page</TableHead>
        <TableHead>Preview vs live</TableHead>
        <TableHead className="hidden md:table-cell">Source</TableHead>
        <TableHead className="pr-4">
          <span className="sr-only">Open</span>
        </TableHead>
      </TableRow>
    </TableHeader>
  );
}

const rowKey = (row: TreeRow) => `${row.node.kind}:${row.node.kind === 'page' ? row.node.page.pageId : row.node.path}`;

export function PageTree({
  pages,
  searching,
  selected,
  onSelect,
  sourceName,
  onOpen,
  onPreview,
  pending,
  sourceShort,
  siteId,
}: {
  /** The pages the filters show (the List view's list). */
  pages: ReleasePage[];
  /** A search is typed: folders holding a match stay open. */
  searching: boolean;
  selected: readonly string[];
  /** The new selection (explicit page IDs, as in the List view). */
  onSelect: (next: string[]) => void;
  sourceName: (id: string) => string;
  onOpen: (id: string) => void;
  /** «Preview this page» of a row (preview-page.ts). */
  onPreview?: (page: ReleasePage) => void;
  pending: ReadonlyMap<string, PendingChange>;
  sourceShort: string;
  siteId: string;
}) {
  const root = useMemo(() => buildTree(pages, pending), [pages, pending]);
  const [open, setOpen] = useState<Set<string> | null>(null);
  // The first tree of a site opens its top level; later trees keep what the author opened.
  useEffect(() => setOpen(null), [siteId]);
  const opened = useMemo(() => {
    const base = open ?? defaultOpen(root);
    if (!searching) return base;
    const forced = openForMatches(root);
    for (const path of base) forced.add(path);
    return forced;
  }, [open, root, searching]);
  const rows = useMemo(() => visibleRows(root, opened), [root, opened]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const [active, setActive] = useState<string | null>(null);
  const tbody = useRef<HTMLTableSectionElement>(null);
  const activeKey = active !== null && rows.some((r) => rowKey(r) === active) ? active : rows[0] ? rowKey(rows[0]) : null;

  const setFolder = useCallback(
    (path: string, on: boolean) => {
      setOpen((current) => {
        const next = new Set(current ?? defaultOpen(root));
        if (on) next.add(path);
        else next.delete(path);
        return next;
      });
    },
    [root],
  );

  const focusRow = (key: string) => {
    setActive(key);
    window.requestAnimationFrame(() => tbody.current?.querySelector<HTMLElement>(`tr[data-tree-key="${CSS.escape(key)}"]`)?.focus());
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: TreeRow, index: number) => {
    if (event.target !== event.currentTarget) return; // a control inside the row handles its own keys
    const node = row.node;
    const go = (i: number) => {
      const target = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (target) focusRow(rowKey(target));
    };
    switch (event.key) {
      case 'ArrowDown':
        go(index + 1);
        break;
      case 'ArrowUp':
        go(index - 1);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(rows.length - 1);
        break;
      case 'ArrowRight':
        if (node.kind === 'folder') {
          if (!opened.has(node.path)) setFolder(node.path, true);
          else go(index + 1);
        }
        break;
      case 'ArrowLeft':
        if (node.kind === 'folder' && opened.has(node.path)) setFolder(node.path, false);
        else if (row.parent) focusRow(`folder:${row.parent}`);
        break;
      case 'Enter':
        if (node.kind === 'folder') setFolder(node.path, !opened.has(node.path));
        else onOpen(node.page.pageId);
        break;
      case ' ':
        if (node.kind === 'folder') {
          if (node.selectable.length) onSelect(toggleFolder(node, selected));
        } else if (node.page.selectable) onSelect(selectedSet.has(node.page.pageId) ? selected.filter((id) => id !== node.page.pageId) : [...selected, node.page.pageId]);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const all = useMemo(() => folderPaths(root), [root]);
  const allOpen = all.length > 0 && all.every((path) => opened.has(path));
  return (
    <div data-testid="page-tree">
      {all.length ? (
        <p className="text-muted-foreground px-4 pt-2 text-xs md:px-5">
          {/* One button: Collapse all once every folder is open, else Expand all. */}
          <button type="button" className={cn(textButtonClass, 'min-h-8')} onClick={() => setOpen(allOpen ? new Set() : new Set(all))} data-testid="tree-expand-all">
            {allOpen ? 'Collapse all' : 'Expand all'}
          </button>
        </p>
      ) : null}
      <div data-slot="table-container" className="relative w-full overflow-x-auto">
        <table role="treegrid" aria-label="Pages by folder" data-slot="table" className="w-full caption-bottom text-sm">
          <TreeHeader />
          <tbody ref={tbody} data-slot="table-body" className="[&_tr:last-child]:border-0">
            {rows.map((row, index) => {
              const key = rowKey(row);
              const aria = { 'aria-level': row.level, 'aria-posinset': row.position, 'aria-setsize': row.size, tabIndex: key === activeKey ? 0 : -1, 'data-tree-key': key, onKeyDown: (e: KeyboardEvent<HTMLTableRowElement>) => onKeyDown(e, row, index), onFocus: () => setActive(key) };
              const indent = { paddingLeft: `${(row.level - 1) * 1.25}rem` };
              if (row.node.kind === 'page') {
                const page = row.node.page;
                return (
                  <PageRow
                    key={key}
                    page={page}
                    sourceName={page.source ? sourceName(page.source) : null}
                    checked={selectedSet.has(page.pageId)}
                    onChange={(on) => onSelect(on ? [...selected, page.pageId] : selected.filter((id) => id !== page.pageId))}
                    onOpen={() => onOpen(page.pageId)}
                    onPreview={onPreview ? () => onPreview(page) : undefined}
                    pending={pending.get(page.pageId) ?? null}
                    sourceShort={sourceShort}
                    tree={{ row: aria, indent: { paddingLeft: `${(row.level - 1) * 1.25 + 1}rem` }, label: row.node.label }}
                  />
                );
              }
              const folder: FolderNode = row.node;
              const isOpen = opened.has(folder.path);
              const state = folderState(folder, selectedSet);
              const summary = folderSummary(folder.counts, sourceShort);
              return (
                <TableRow key={key} {...aria} aria-expanded={isOpen} className="bg-muted/20 focus-visible:ring-ring/50 outline-none focus-visible:ring-2" data-folder={folder.path} data-open={String(isOpen)}>
                  <TableCell className="w-10 pl-4">
                    {folder.selectable.length ? <TriState state={state} label={`Select the ${folder.selectable.length} changed pages in ${folder.label}`} onChange={() => onSelect(toggleFolder(folder, selected))} /> : null}
                  </TableCell>
                  <TableCell className="min-w-0" colSpan={4}>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5" style={indent}>
                      <button
                        type="button"
                        tabIndex={-1}
                        className="hover:text-primary flex min-h-8 cursor-pointer items-center gap-1 text-left font-medium"
                        aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${folder.label}`}
                        onClick={() => setFolder(folder.path, !isOpen)}
                        data-testid="folder-toggle"
                      >
                        <ChevronRight aria-hidden="true" className={cn('size-4 shrink-0 transition-transform motion-reduce:transition-none', isOpen && 'rotate-90')} />
                        {isOpen ? <FolderOpen aria-hidden="true" className="text-muted-foreground size-4 shrink-0" /> : <Folder aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />}
                        <span className="wrap-anywhere">{folder.label}</span>
                      </button>
                      <span className="text-muted-foreground min-w-0 text-xs" data-testid="folder-counts">
                        {summary}
                      </span>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
