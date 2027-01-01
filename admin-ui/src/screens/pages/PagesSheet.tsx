// The sheet of page rows under the strip: filters, the count line with the selection and Expand all,
// and the rows as a tree (role treegrid) or a flat list (role grid), read a part at a time (use-pages-data.ts).
import { useLayoutEffect, useRef } from 'react';

import type { FolderSummary, PageAnswer } from '../../api/pages-types';
import { ListFilters } from './ListFilters';
import { FolderRowView } from './FolderRow';
import { GraphPickBar } from './GraphPickBar';
import { PageRowView, type RowPick } from './PageRows';
import { ErrorRow, MoreRow, SkeletonRow } from './PlaceholderRows';
import type { Columns } from './row-parts';
import { CountLine, NextPage, NoRows, TreeTools } from './SheetParts';
import { ROOT, isWithin } from './select-rules';
import { sheetRows } from './sheet-rows';
import type { Row } from './tree-model';
import type { GraphPick } from './use-graph-pick';
import type { PagesData, PagesQuery } from './use-pages-data';
import { type RowActions, useRowsKeys } from './use-rows-keys';

import { cn } from '@/lib/utils';

export interface SheetSelection {
  isChecked: (page: PageAnswer) => boolean;
  setPages: (pages: readonly PageAnswer[], on: boolean) => void;
  folderState: (path: string) => 'all' | 'some' | 'none';
  setFolder: (path: string, on: boolean) => void;
  /** Pages the selection publishes; null while it cannot be counted. */
  count: number | null;
  selectAll: () => void;
  selectNone: () => void;
}

export interface PagesSheetProps {
  data: PagesData;
  query: PagesQuery;
  setQuery: (next: Partial<PagesQuery>) => void;
  selection: SheetSelection;
  /** Choosing pages for the storage graph; null: not offered. While it is on, the ticks are its own. */
  graphPick: GraphPick | null;
  /** Ticking is offered (a preview to publish from, nothing blocks the screen). */
  canPick: boolean;
  sources: { id: string; name: string }[];
  /** Pages with an edit waiting in the source (the pending check). */
  pending: ReadonlySet<string>;
  onOpen: (id: string) => void;
}

/** The pages to publish a folder row's tick covers in a search: the matches beneath it. */
const matchesIn = (rows: readonly Row[], path: string): PageAnswer[] =>
  rows.flatMap((row) =>
    row.kind === 'page' && row.page.publishable && isWithin(row.page.folder, path) ? [row.page] : [],
  );

function searchFolderState(selection: SheetSelection, pages: readonly PageAnswer[]): 'all' | 'some' | 'none' {
  const on = pages.filter((page) => selection.isChecked(page)).length;
  return on === 0 ? 'none' : on === pages.length ? 'all' : 'some';
}

function rowActions(props: PagesSheetProps, rows: readonly Row[], searching: boolean): RowActions {
  const { data, selection } = props;
  const tickFolder = (path: string) => {
    if (searching) {
      const pages = matchesIn(rows, path);
      selection.setPages(pages, searchFolderState(selection, pages) !== 'all');
    } else selection.setFolder(path, selection.folderState(path) !== 'all');
  };
  return {
    toggleFolder: (path, open) => data.tree.toggle(path, open),
    showAll: (path) => data.tree.loadFolder(path),
    openPage: props.onOpen,
    tick: (row) => {
      if (props.graphPick?.on) {
        if (row.kind === 'page') props.graphPick.toggle(row.page.id);
        return;
      }
      if (!props.canPick) return;
      if (row.kind === 'page' && row.page.publishable) selection.setPages([row.page], !selection.isChecked(row.page));
      if (row.kind === 'folder' && row.summary.toPublish) tickFolder(row.path);
    },
  };
}

/** The tick of a page row: the storage graph's while pages are chosen for it, else publishing's. */
function pickOf({ graphPick, selection }: PagesSheetProps, page: PageAnswer): RowPick | null {
  const label = `Select ${page.title ?? page.path}`;
  if (graphPick?.on) {
    const checked = graphPick.pages.includes(page.id);
    const onChange = () => graphPick.toggle(page.id);
    return { label: `${label} for the storage graph`, checked, disabled: graphPick.full && !checked, onChange };
  }
  if (!page.publishable) return null;
  const checked = selection.isChecked(page);
  return { label, checked, disabled: false, onChange: (on) => selection.setPages([page], on) };
}

function columnsOf(props: PagesSheetProps, root: FolderSummary | undefined): Columns {
  const publishing = props.canPick && (root?.toPublish ?? 0) > 0;
  const pick = publishing || Boolean(props.graphPick?.on);
  const mark = publishing || (root?.edited ?? 0) > 0 || (root?.dataUpdated ?? 0) > 0 || props.pending.size > 0;
  return { pick, mark, source: props.sources.length > 1 };
}

/** The sheet keeps its height while its rows are read anew: the page does not jump to the top under the reader. */
function useKeptHeight(isRead: boolean) {
  const sheet = useRef<HTMLElement>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    if (isRead && sheet.current) height.current = sheet.current.offsetHeight;
  });
  return { sheet, style: isRead ? undefined : { minHeight: height.current } };
}

export function PagesSheet(props: PagesSheetProps) {
  const { data, query, selection } = props;
  const { sheet, style } = useKeptHeight(data.shown);
  const root = data.tree.data.summaries.get(ROOT);
  const searching = query.query.trim() !== '';
  const { rows, inTree, paged } = sheetRows({
    query,
    tree: data.tree,
    list: data.list.list,
    search: data.search,
    root,
  });
  const actions = rowActions(props, rows, searching);
  const keys = useRowsKeys(rows, actions);
  const columns = columnsOf(props, root);
  const span = 2 + Number(columns.pick) + Number(columns.mark) + Number(columns.source);
  const sourceName = (id: string | null) => props.sources.find((s) => s.id === id)?.name ?? id;
  const showTools = inTree && !searching && query.filter === 'all' && query.source === '';

  const renderRow = (row: Row) => {
    const treeAttrs = inTree ? { 'aria-level': row.depth + 1 } : {};
    if (row.kind === 'page') {
      return (
        <PageRowView
          key={row.key}
          page={row.page}
          depth={row.depth}
          top={row.top}
          inTree={inTree}
          columns={columns}
          pick={pickOf(props, row.page)}
          pending={props.pending.has(row.page.id)}
          sourceName={sourceName(row.page.source)}
          query={searching ? query.query.trim() : ''}
          onOpen={() => props.onOpen(row.page.id)}
          row={{ ...keys.rowProps(row), ...treeAttrs }}
        />
      );
    }
    if (row.kind === 'folder') {
      const matches = searching ? matchesIn(rows, row.path) : [];
      const state = searching ? searchFolderState(selection, matches) : selection.folderState(row.path);
      const pickable =
        columns.pick && !props.graphPick?.on && (searching ? matches.length > 0 : row.summary.toPublish > 0);
      return (
        <FolderRowView
          key={row.key}
          path={row.path}
          label={row.label}
          summary={row.summary}
          depth={row.depth}
          open={row.open}
          known={row.known}
          loading={row.loading}
          columns={columns}
          pick={pickable ? { state, onChange: () => actions.tick(row) } : null}
          onToggle={() => data.tree.toggle(row.path, !row.open)}
          onShowAll={() => data.tree.loadFolder(row.path)}
          query={searching ? query.query.trim() : ''}
          row={{ ...keys.rowProps(row), ...treeAttrs }}
        />
      );
    }
    if (row.kind === 'skeleton') return <SkeletonRow key={row.key} span={span} depth={row.depth} />;
    if (row.kind === 'error') {
      return (
        <ErrorRow
          key={row.key}
          span={span}
          depth={row.depth}
          label={row.label}
          message={row.message}
          onRetry={() => data.tree.loadFolder(row.folder)}
        />
      );
    }
    const left =
      (data.tree.data.summaries.get(row.folder)?.children.pages ?? 0) -
      (data.tree.data.entries.get(row.folder)?.pages.length ?? 0);
    return (
      <MoreRow
        key={row.key}
        span={span}
        depth={row.depth}
        label={row.label}
        count={Math.min(100, Math.max(left, 0))}
        onMore={() => moreOf(data, row.folder)}
      />
    );
  };

  return (
    <section
      ref={sheet}
      style={style}
      className="bg-card text-card-foreground overflow-clip rounded-xl border"
      aria-label="Pages of this site"
      id="pages-list"
      data-testid="pages-panel"
    >
      <ListFilters
        query={query}
        setQuery={props.setQuery}
        total={root?.pages ?? null}
        toPublish={root?.toPublish ?? null}
        sources={props.sources}
      />
      <div className="bg-card sticky top-0 z-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-4 py-2 md:px-5">
        {props.graphPick?.on ? (
          <GraphPickBar pick={props.graphPick} />
        ) : (
          <>
            <CountLine root={root} props={props} searching={searching} />
            {showTools ? <TreeTools props={props} root={root} /> : null}
          </>
        )}
      </div>
      {rows.length ? (
        <table
          role={inTree ? 'treegrid' : 'grid'}
          aria-label={inTree ? 'Pages by folder' : 'Pages'}
          className="w-full text-sm max-sm:block max-sm:[&>tbody]:block"
        >
          <tbody ref={keys.body}>{rows.map(renderRow)}</tbody>
        </table>
      ) : (
        <NoRows props={props} searching={searching} />
      )}
      {paged && !searching ? <NextPage data={data} /> : null}
      {searching && (data.search.answer?.total ?? 0) > (data.search.answer?.pages.length ?? 0) ? (
        <p className={cn('text-muted-foreground border-t px-4 py-3 text-xs md:px-5')}>
          Showing the first {data.search.answer?.pages.length} matches: type more to narrow the search.
        </p>
      ) : null}
    </section>
  );
}

/** The next page of a folder's pages (pages.tree cursor). */
function moreOf(data: PagesData, folder: string) {
  const cursor = data.tree.data.entries.get(folder)?.cursor;
  if (cursor) data.tree.loadFolder(folder, cursor);
}
