// A folder row of the Pages list: its tri-state checkbox, the roll-up «N to publish», its name and the quiet
// count, «1 of 24 · show all» while only the pages that need attention are known.
import { ChevronRight } from 'lucide-react';
import { useEffect, useRef } from 'react';

import type { FolderSummary } from '../../api/pages-types';
import { plural } from '../shared';
import { FolderMark } from './PageMark';
import { CELL, type Columns, Highlight, INDENT, ROW, type RowProps, indent } from './row-parts';

import { Checkbox } from '@/components/ui/checkbox';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function TriState({ state, label, onChange }: { state: 'all' | 'some' | 'none'; label: string; onChange: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some';
  }, [state]);
  return (
    <Checkbox
      ref={ref}
      tabIndex={-1}
      aria-label={label}
      checked={state === 'all'}
      aria-checked={state === 'some' ? 'mixed' : state === 'all'}
      onChange={onChange}
    />
  );
}

/** «Preview» and «Live»: the server's links; Live is inert for a page not live yet. */

export interface FolderRowViewProps {
  path: string;
  label: string;
  summary: FolderSummary;
  depth: number;
  open: boolean;
  known: number | null;
  loading: boolean;
  columns: Columns;
  /** The folder's checkbox; null when nothing beneath it can be published. */
  pick: { state: 'all' | 'some' | 'none'; onChange: () => void } | null;
  onToggle: () => void;
  onShowAll: () => void;
  query: string;
  row: RowProps;
}

/** The quiet count after a folder's name: «9 pages», or «1 of 24 · show all» while only some are known. */
function FolderCount(props: Pick<FolderRowViewProps, 'summary' | 'known' | 'loading' | 'onShowAll' | 'label'>) {
  const { summary, known } = props;
  return (
    <span className="text-muted-foreground text-xs" data-testid="folder-counts">
      {known !== null ? (
        <>
          {known} of {summary.pages} ·{' '}
          <button
            type="button"
            className={textButtonClass}
            onClick={props.onShowAll}
            aria-label={`Show all pages of ${props.label}`}
            data-testid="show-all"
          >
            show all
          </button>
        </>
      ) : (
        plural(summary.pages, 'page')
      )}
      {props.loading ? ' · loading…' : ''}
    </span>
  );
}

export function FolderRowView(props: FolderRowViewProps) {
  const { summary, columns } = props;
  const tipId = `tip-${props.row['data-tree-key']}`;
  return (
    <tr
      {...props.row}
      className={cn(ROW, 'max-sm:flex max-sm:items-center')}
      data-folder={props.path}
      aria-expanded={props.open}
      aria-describedby={summary.toPublish ? tipId : undefined}
    >
      {columns.pick ? (
        <td className={cn(CELL, 'w-10 pl-4')}>
          {props.pick ? (
            <TriState
              state={props.pick.state}
              label={`Select every page to publish in ${props.label}`}
              onChange={props.pick.onChange}
            />
          ) : null}
        </td>
      ) : null}
      {columns.mark ? (
        <td className={cn(CELL, 'w-28 max-sm:hidden')}>
          <FolderMark toPublish={summary.toPublish} tipId={tipId} />
        </td>
      ) : null}
      <td
        className={cn(CELL, INDENT, 'max-sm:grow')}
        style={indent(props.depth)}
        colSpan={(columns.source ? 1 : 0) + 2}
      >
        <span className="flex flex-wrap items-center gap-x-2">
          <button
            type="button"
            tabIndex={-1}
            className="hover:text-primary inline-flex min-h-6 cursor-pointer items-center gap-1 font-mono text-sm font-semibold"
            onClick={props.onToggle}
            aria-label={`${props.label}, ${props.open ? 'close' : 'open'} folder`}
            data-testid="folder-toggle"
          >
            <ChevronRight
              className={cn('size-4 shrink-0 transition-transform', props.open && 'rotate-90')}
              aria-hidden="true"
            />
            <span>
              <Highlight text={props.label} query={props.query} />/
            </span>
          </button>
          <FolderCount {...props} />
          {summary.toPublish ? (
            <span className="text-mark text-xs font-semibold sm:hidden">{summary.toPublish} to publish</span>
          ) : null}
        </span>
      </td>
    </tr>
  );
}

/** Shared by the placeholder rows: one cell across the table. */
