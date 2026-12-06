// The head of the Pages list: search, All | To publish, the source (with 2+ sources) and Tree | List.
import { List, ListTree, Search } from 'lucide-react';

import type { PagesQuery } from './use-pages-data';

import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { cn } from '@/lib/utils';

const SEGMENT = 'inline-flex rounded-md border bg-card';
const SEGMENT_BUTTON = cn(
  'min-h-9 cursor-pointer px-3 text-sm font-medium first:rounded-l-md last:rounded-r-md not-first:border-l',
  'aria-pressed:bg-accent aria-pressed:text-primary text-foreground hover:bg-muted',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px] pointer-coarse:min-h-11',
);

export interface ListFiltersProps {
  query: PagesQuery;
  setQuery: (next: Partial<PagesQuery>) => void;
  /** Pages of the site and of them to publish (the root folder's counts). */
  total: number | null;
  toPublish: number | null;
  sources: { id: string; name: string }[];
}

function SearchBox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="relative min-w-48 flex-1">
      <span className="sr-only">Search pages</span>
      <Search
        className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
        aria-hidden="true"
      />
      <Input
        id="pages-search"
        type="search"
        className="pl-8"
        placeholder="Find a page"
        aria-label="Search pages"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function StatusFilter({ query, setQuery, total, toPublish }: Omit<ListFiltersProps, 'sources'>) {
  const options = [
    { value: 'all' as const, label: 'All', count: total },
    { value: 'toPublish' as const, label: 'To publish', count: toPublish },
  ];
  return (
    <div role="group" aria-label="Show" className={SEGMENT} data-testid="status-filter">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={query.filter === option.value}
          className={SEGMENT_BUTTON}
          onClick={() => setQuery({ filter: option.value })}
        >
          {option.label}
          {option.count !== null ? <span className="ml-1.5 tabular-nums">{option.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

function ViewToggle({ query, setQuery }: Pick<ListFiltersProps, 'query' | 'setQuery'>) {
  const views = [
    { value: 'tree' as const, label: 'Tree', Icon: ListTree },
    { value: 'list' as const, label: 'List', Icon: List },
  ];
  return (
    <div role="group" aria-label="View" className={cn(SEGMENT, 'sm:ml-auto')} data-testid="view-toggle">
      {views.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={query.view === value}
          className={SEGMENT_BUTTON}
          onClick={() => setQuery({ view: value })}
        >
          <span className="inline-flex items-center gap-1.5">
            <Icon className="size-4" aria-hidden="true" />
            <span className="max-sm:sr-only">{label}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

export function ListFilters(props: ListFiltersProps) {
  const { query, setQuery, sources } = props;
  return (
    <div
      className="flex flex-wrap items-center gap-3 border-b px-4 py-3 md:px-5"
      role="group"
      aria-label="Filter pages"
    >
      <SearchBox value={query.query} onChange={(value) => setQuery({ query: value })} />
      <StatusFilter {...props} />
      {sources.length > 1 ? (
        <NativeSelect aria-label="Source" value={query.source} onChange={(e) => setQuery({ source: e.target.value })}>
          <NativeSelectOption value="">All sources</NativeSelectOption>
          {sources.map((source) => (
            <NativeSelectOption key={source.id} value={source.id}>
              {source.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : null}
      <ViewToggle query={query} setQuery={setQuery} />
    </div>
  );
}
