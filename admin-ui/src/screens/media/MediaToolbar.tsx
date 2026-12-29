// The head of the picture list: search, tag, kind, folder (on a phone), what is missing, the order and Table | Grid.
import { Folder, LayoutGrid, Rows3, Search } from 'lucide-react';

import type { MediaOrder, MediaTags } from '../../api/media-types';
import { KINDS } from './file-kind';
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
  /** Whether the account may see which items stand on no page. */
  offersNoPage: boolean;
}

type FilterProps = Pick<ToolbarProps, 'filter' | 'setFilter'>;

function TagFilter({ filter, setFilter, tags }: FilterProps & Pick<ToolbarProps, 'tags'>) {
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

/** The items on no page have an order of their own. */
function LargestFirst() {
  return (
    <NativeSelect aria-label="Order" className="pointer-coarse:h-11" disabled>
      <NativeSelectOption>Largest first</NativeSelectOption>
    </NativeSelect>
  );
}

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

function KindFilter({ filter, setFilter }: FilterProps) {
  return (
    <NativeSelect
      aria-label="Kind"
      className="pointer-coarse:h-11"
      value={filter.kind}
      onChange={(event) => setFilter({ kind: event.target.value })}
    >
      <NativeSelectOption value="">Every kind</NativeSelectOption>
      {Object.entries(KINDS).map(([kind, [, many]]) => (
        <NativeSelectOption key={kind} value={kind}>
          {many}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

const NOT_COMBINED_ID = 'media-not-combined';

interface ToggleProps {
  label: string;
  isOn: boolean;
  onToggle: () => void;
  isOff?: boolean;
}

/** `isOff`: it cannot be used now; the line below the filters says why. */
function Toggle({ label, isOn, onToggle, isOff = false }: ToggleProps) {
  return (
    <Button
      type="button"
      variant={isOn ? 'secondary' : 'outline'}
      className="pointer-coarse:h-11"
      aria-pressed={isOn}
      disabled={isOff}
      aria-describedby={isOff ? NOT_COMBINED_ID : undefined}
      onClick={onToggle}
    >
      {label}
    </Button>
  );
}

function WithoutAlt({ filter, setFilter }: FilterProps) {
  const toggle = () => setFilter({ withoutAlt: !filter.withoutAlt });
  return <Toggle label="No alt text" isOn={filter.withoutAlt} isOff={filter.onNoPage} onToggle={toggle} />;
}

/** The server combines it with folder, kind and tag only: what else is chosen is taken back, never silently kept. */
function OnNoPage({ filter, setFilter }: FilterProps) {
  const alone = { onNoPage: true, text: '', withoutAlt: false, isTrash: false };
  const toggle = () => setFilter(filter.onNoPage ? { onNoPage: false } : alone);
  return <Toggle label="On no page" isOn={filter.onNoPage} onToggle={toggle} />;
}

function NotCombined() {
  return (
    <p id={NOT_COMBINED_ID} className="text-muted-foreground basis-full text-xs">
      “On no page” goes together with a folder, a kind and a tag, not with the search, “No alt text” or the trash.
    </p>
  );
}

export function MediaToolbar(props: ToolbarProps) {
  const { filter, setFilter, order, setOrder, tags, view, setView, onFolders, offersNoPage } = props;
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
          disabled={filter.onNoPage}
          aria-describedby={filter.onNoPage ? NOT_COMBINED_ID : undefined}
          onChange={(event) => setFilter({ text: event.target.value })}
        />
      </label>
      <Button type="button" variant="outline" className="md:hidden pointer-coarse:h-11" onClick={onFolders}>
        <Folder aria-hidden="true" />
        <span className="max-w-32 truncate">{filter.isTrash ? 'Trash' : filter.folder || 'Folders'}</span>
      </Button>
      <TagFilter filter={filter} setFilter={setFilter} tags={tags} />
      <KindFilter filter={filter} setFilter={setFilter} />
      <WithoutAlt filter={filter} setFilter={setFilter} />
      {offersNoPage ? <OnNoPage filter={filter} setFilter={setFilter} /> : null}
      {filter.onNoPage ? <LargestFirst /> : <OrderSelect order={order} setOrder={setOrder} />}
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
      {filter.onNoPage ? <NotCombined /> : null}
    </div>
  );
}
