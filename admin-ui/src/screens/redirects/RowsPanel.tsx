// The list of rows with its head: search in the addresses, Preview | Live | Changes with their counts, and the rows a
// hundred at a time.
import { Search } from 'lucide-react';
import { useId } from 'react';

import type { RedirectList, RowsView } from '../../api/redirects-types';
import { RowsTable } from './Rows';
import { ShowMore } from './ShowMore';
import type { Paged } from './use-paged';
import type { AnyRow, RowsQuery } from './use-redirects';
import { type Counts, UNREAD, VIEWS, noRowsText, rowsIn } from './words';

import { EmptyState } from '@/components/empty-state';
import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { Input } from '@/components/ui/input';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const SEGMENT = 'inline-flex rounded-md border bg-card';
const SEGMENT_BUTTON = cn(
  'min-h-9 cursor-pointer px-3 text-sm font-medium first:rounded-l-md last:rounded-r-md not-first:border-l',
  'aria-pressed:bg-accent aria-pressed:text-primary text-foreground hover:bg-muted',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px] pointer-coarse:min-h-11',
);

const VIEW_KEYS = Object.keys(VIEWS) as RowsView[];

interface HeadProps {
  query: RowsQuery;
  /** What stands in the search field, before the list follows it. */
  typed: string;
  counts: Counts;
  onType: (text: string) => void;
  onView: (view: RowsView) => void;
}

function ViewFilter({ query, counts, onView }: Pick<HeadProps, 'query' | 'counts' | 'onView'>) {
  return (
    <div role="group" aria-label="Show" className={SEGMENT} data-testid="rows-view">
      {VIEW_KEYS.map((view) => (
        <button
          key={view}
          type="button"
          aria-pressed={query.view === view}
          className={SEGMENT_BUTTON}
          onClick={() => onView(view)}
        >
          {VIEWS[view]}
          {rowsIn(counts[view]) === null ? null : (
            <span className="ml-1.5 tabular-nums">{rowsIn(counts[view])?.toLocaleString('en-US')}</span>
          )}
        </button>
      ))}
    </div>
  );
}

function Head({ typed, onType, ...filter }: HeadProps) {
  return (
    <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Filter rows">
      <label className="relative min-w-48 flex-1">
        <span className="sr-only">Search rows</span>
        <Search
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
          aria-hidden="true"
        />
        <Input
          type="search"
          className="pl-8"
          placeholder="Find an address"
          aria-label="Search rows"
          spellCheck={false}
          value={typed}
          onChange={(event) => onType(event.target.value)}
        />
      </label>
      <ViewFilter {...filter} />
    </div>
  );
}

interface ListProps {
  query: RowsQuery;
  rows: Paged<AnyRow, RedirectList>;
  onClear: () => void;
}

const withheldIn = ({ first }: ListProps['rows']): number => first?.withheld ?? 0;

function saidOf({ query, rows }: ListProps): string {
  if (rows.failure !== null) return '';
  if (rows.first === null || rows.isReading) return 'Reading the rows…';
  if (rows.total === 0) return noRowsText(query.view, query.find, withheldIn(rows));
  return `${rows.total.toLocaleString('en-US')} ${rows.total === 1 ? 'row' : 'rows'}`;
}

function Empty({ query, rows, onClear }: ListProps) {
  return (
    <EmptyState icon={query.find === '' ? undefined : ICON.noMatch} testId="rows-empty">
      {noRowsText(query.view, query.find, withheldIn(rows))}{' '}
      {query.find === '' ? null : (
        <button type="button" className={textButtonClass} onClick={onClear}>
          Show all rows
        </button>
      )}
    </EmptyState>
  );
}

function List(list: ListProps) {
  const { query, rows } = list;
  if (rows.failure !== null) {
    return (
      <div data-testid="rows-unread">
        <Note title={UNREAD[query.view]} warning>
          {rows.failure.message}
        </Note>
      </div>
    );
  }
  if (rows.first === null) return <p className="text-muted-foreground text-sm">Reading the rows…</p>;
  if (rows.total === 0) return <Empty {...list} />;
  return (
    <>
      {rows.wasRestarted ? (
        <p className="text-muted-foreground text-sm">The rows changed meanwhile. They were read again.</p>
      ) : null}
      <RowsTable view={query.view} rows={rows.rows} isBusy={rows.isReading} />
      {rows.addFailure === null ? null : <p className="text-destructive text-sm">{rows.addFailure.message}</p>}
      <ShowMore
        shown={rows.rows.length}
        total={rows.total}
        hasMore={rows.hasMore}
        isAdding={rows.isAdding}
        noun="rows"
        onMore={rows.more}
      />
    </>
  );
}

export function RowsPanel({ rows, onClear, ...head }: HeadProps & Pick<ListProps, 'rows' | 'onClear'>) {
  const id = useId();
  const list = { query: head.query, rows, onClear };
  return (
    <section className="grid gap-3" aria-labelledby={id} data-testid="redirects-rows">
      <h2 id={id} className="font-semibold">
        Rows
      </h2>
      <Head {...head} />
      <p role="status" className="sr-only" data-testid="rows-said">
        {saidOf(list)}
      </p>
      <List {...list} />
    </section>
  );
}
