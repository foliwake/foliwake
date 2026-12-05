// The parts of the Pages sheet around its rows: the count line with the selection, Expand all and Collapse
// all, why there are no rows, and the next page of the flat list.
import { useEffect, useRef, type ReactNode } from 'react';

import type { FolderSummary } from '../../api/pages-types';
import { plural } from '../shared';
import type { PagesSheetProps } from './PagesSheet';
import { EXPAND_CAP, type PagesData } from './use-pages-data';

import { textButtonClass } from '@/lib/classes';

export function CountLine({
  root,
  props,
  searching,
}: {
  root: FolderSummary | undefined;
  props: PagesSheetProps;
  searching: boolean;
}) {
  const { data, selection } = props;
  const search = data.search;
  const total = root?.pages ?? 0;
  let line: ReactNode = root ? plural(total, 'page') : 'Reading pages…';
  if (searching) {
    line = search.loading ? 'Searching…' : `${search.answer?.total ?? 0} of ${plural(total, 'page')}`;
  }
  return (
    <span className="text-muted-foreground text-xs font-medium" aria-live="polite" data-testid="count-line">
      {line}
      {!searching && root?.toPublish ? <span className="text-mark"> · {root.toPublish} to publish</span> : null}
      {props.canPick && selection.count !== null && (root?.toPublish ?? 0) > 0 ? (
        <>
          {' · '}
          <span data-testid="selection-summary">{selection.count} selected</span>
          {selection.count < (root?.toPublish ?? 0) ? (
            <>
              {' · '}
              <button type="button" className={textButtonClass} onClick={selection.selectAll}>
                Select all
              </button>
            </>
          ) : null}
          {selection.count > 0 ? (
            <>
              {' · '}
              <button type="button" className={textButtonClass} onClick={selection.selectNone}>
                Select none
              </button>
            </>
          ) : null}
        </>
      ) : null}
    </span>
  );
}

export function TreeTools({ props, root }: { props: PagesSheetProps; root: FolderSummary | undefined }) {
  const tree = props.data.tree;
  const overCap = (root?.pages ?? 0) > EXPAND_CAP;
  return (
    <span className="flex gap-4 text-xs">
      {overCap ? (
        <span className="text-muted-foreground" title={`Over ${EXPAND_CAP} pages, folders open one at a time`}>
          Too many pages to expand all
        </span>
      ) : (
        <button
          type="button"
          className={textButtonClass}
          onClick={tree.expandAll}
          disabled={tree.expanding}
          data-testid="tree-expand-all"
        >
          {tree.expanding ? 'Loading all folders…' : 'Expand all'}
        </button>
      )}
      <button type="button" className={textButtonClass} onClick={tree.collapseAll}>
        Collapse all
      </button>
    </span>
  );
}

/** Why there are no rows: nothing matches the search, nothing to publish, or the read failed. */
export function NoRows({ props, searching }: { props: PagesSheetProps; searching: boolean }) {
  const { data, query, setQuery } = props;
  const error = searching ? data.search.error : (data.list.list.error ?? data.tree.rootError);
  let text: ReactNode = null;
  if (error) text = <span className="text-destructive">The pages could not be read: {error}.</span>;
  else if (searching && !data.search.loading) {
    text = (
      <>
        No pages match “{query.query.trim()}”.{' '}
        <button type="button" className={textButtonClass} onClick={() => setQuery({ query: '' })}>
          Clear search
        </button>
      </>
    );
  } else if (query.filter === 'toPublish' && !data.list.list.loading)
    text = 'Nothing to publish: the preview matches live.';
  if (!text) return null;
  return (
    <p className="px-4 py-6 text-sm md:px-5" data-testid="no-pages">
      {text}
    </p>
  );
}

/** «Show the next 50 pages» (and the same on scrolling to the end) for the flat list. */
export function NextPage({ data }: { data: PagesData }) {
  const sentinel = useRef<HTMLDivElement>(null);
  const { list, more } = data.list;
  useEffect(() => {
    const target = sentinel.current;
    if (!target || !list.cursor || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more());
    observer.observe(target);
    return () => observer.disconnect();
  }, [list.cursor, more]);
  if (!list.cursor) return null;
  return (
    <div ref={sentinel} className="border-t px-4 py-3 text-sm md:px-5">
      <button type="button" className={textButtonClass} onClick={() => more()} disabled={list.loading}>
        {list.loading ? 'Reading…' : 'Show the next 50 pages'}
      </button>
    </div>
  );
}
