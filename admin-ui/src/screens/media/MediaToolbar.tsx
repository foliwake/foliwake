// The head of the picture list: search, tag, folder (on a phone) and Table | Grid.
import { Folder, LayoutGrid, Rows3, Search } from 'lucide-react';

import type { MediaOrder, MediaTags } from '../../api/media-types';
import type { MediaFilter } from './use-media';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { cn } from '@/lib/utils';

export type MediaView = 'table' | 'grid';

const VIEWS = [
  { value: 'table' as const, label: 'Table', Icon: Rows3 },
  { value: 'grid' as const, label: 'Grid', Icon: LayoutGrid },
];
const VIEW_BUTTON = cn(
  'inline-flex min-h-9 cursor-pointer items-center gap-1.5 px-3 text-sm font-medium outline-none',
  'first:rounded-l-md last:rounded-r-md not-first:border-l hover:bg-muted pointer-coarse:min-h-11',
  'aria-pressed:bg-accent aria-pressed:text-primary focus-visible:ring-ring/50 focus-visible:ring-[3px]',
);

interface ToolbarProps {
  filter: MediaFilter;
  setFilter: (next: Partial<MediaFilter>) => void;
  order: MediaOrder;
  setOrder: (order: MediaOrder) => void;
  tags: MediaTags['tags'];
  view: MediaView;
  setView: (view: MediaView) => void;
  onFolders: () => void;
}

function TagFilter({ filter, setFilter, tags }: Pick<ToolbarProps, 'filter' | 'setFilter' | 'tags'>) {
  // The chosen tag stays in the list when no picture has it any more.
  const names = tags.map(({ tag }) => tag);
  const options = filter.tag === '' || names.includes(filter.tag) ? names : [filter.tag, ...names];
  if (options.length === 0) return null;
  return (
    <NativeSelect
      aria-label="Tag"
      className="max-w-48 pointer-coarse:h-11"
      value={filter.tag}
      onChange={(event) => setFilter({ tag: event.target.value })}
    >
      <NativeSelectOption value="">Every tag</NativeSelectOption>
      {options.map((tag) => (
        <NativeSelectOption key={tag} value={tag}>
          {tag}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

const ORDERS: Record<MediaOrder, string> = { path: 'By name', newest: 'Newest first' };

function OrderSelect({ order, setOrder }: Pick<ToolbarProps, 'order' | 'setOrder'>) {
  return (
    <NativeSelect
      aria-label="Order"
      className="pointer-coarse:h-11"
      value={order}
      onChange={(event) => setOrder(event.target.value as MediaOrder)}
    >
      {Object.entries(ORDERS).map(([value, label]) => (
        <NativeSelectOption key={value} value={value}>
          {label}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

function WithoutAlt({ filter, setFilter }: Pick<ToolbarProps, 'filter' | 'setFilter'>) {
  return (
    <Button
      type="button"
      variant={filter.withoutAlt ? 'secondary' : 'outline'}
      className="pointer-coarse:h-11"
      aria-pressed={filter.withoutAlt}
      onClick={() => setFilter({ withoutAlt: !filter.withoutAlt })}
    >
      No alt text
    </Button>
  );
}

export function MediaToolbar({ filter, setFilter, order, setOrder, tags, view, setView, onFolders }: ToolbarProps) {
  return (
    <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Filter pictures">
      <label className="relative min-w-48 flex-1 max-md:basis-full">
        <span className="sr-only">Search pictures</span>
        <Search
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
          aria-hidden="true"
        />
        <Input
          type="search"
          className="pl-8 pointer-coarse:h-11"
          placeholder="Path, title, alt text or tag"
          maxLength={200}
          value={filter.text}
          onChange={(event) => setFilter({ text: event.target.value })}
        />
      </label>
      <Button type="button" variant="outline" className="md:hidden pointer-coarse:h-11" onClick={onFolders}>
        <Folder aria-hidden="true" />
        <span className="max-w-32 truncate">{filter.isTrash ? 'Trash' : filter.folder || 'Folders'}</span>
      </Button>
      <TagFilter filter={filter} setFilter={setFilter} tags={tags} />
      <WithoutAlt filter={filter} setFilter={setFilter} />
      <OrderSelect order={order} setOrder={setOrder} />
      <div role="group" aria-label="View" className="bg-card ml-auto inline-flex rounded-md border">
        {VIEWS.map(({ value, label, Icon }) => (
          <button
            key={value}
            type="button"
            aria-pressed={view === value}
            className={VIEW_BUTTON}
            onClick={() => setView(value)}
          >
            <Icon className="size-4" aria-hidden="true" />
            <span className="max-sm:sr-only">{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
