// The list of Pages: the preview state, the filter bar and the rows (List or Tree).
import { Search } from 'lucide-react';

import type { ReleasePage, ReleaseView, SiteView } from '../../api/types';
import { ProblemList, problemSummary } from '../../components/problem-list';
import { siteHash } from '../../routes';
import { plural } from '../shared';
import { LinkNote } from '../path/LinkNote';
import type { SitePath } from '../path/use-site-path';
import { link, textButton } from './links';
import { PageTable } from './PageTable';
import { PageTree } from './PageTree';
import { shownState, toggleShown } from './selection';
import type { usePageFilters } from './usePageFilters';

import { EmptyState } from '@/components/empty-state';
import { ICON } from '@/components/icons';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { cn } from '@/lib/utils';

type Filters = ReturnType<typeof usePageFilters>;

/** Whether there is a preview, its links, and the pages left out of it. */
export function PreviewStatus({
  site,
  release,
  view,
}: {
  site: SiteView;
  release: ReleaseView | null;
  view: SitePath['view'];
}) {
  return (
    <>
      <div
        data-testid="preview-status"
        className="grid gap-1 border-b px-4 py-3 text-sm empty:hidden md:px-5"
        id="pages-list"
      >
        {release && !release.available ? (
          <p className="text-muted-foreground">The preview state is unavailable: {release.reason}</p>
        ) : null}
        {view && !view.preview ? (
          <p data-testid="preview-none">No preview yet. Take the content into a preview to prepare one.</p>
        ) : null}
        {view ? <LinkNote links={view.links} siteId={site.id} /> : null}
      </div>

      {view?.omitted?.length ? (
        <div className="bg-warning-surface grid gap-2 border-b px-4 py-3 text-sm md:px-5" data-testid="left-out">
          <p>
            <strong>
              {plural(view.omitted.length, 'page was', 'pages were')} left out of the latest preview update
            </strong>{' '}
            · their published version is unchanged · {problemSummary(view.omitted.flatMap((page) => page.problems))}
          </p>
          <ProblemList
            problems={view.omitted.flatMap((page) => page.problems)}
            testId="omitted-problems"
            support={view.omitted.map((page) => page.pageId ?? page.file).join(', ')}
          />
        </div>
      ) : view && (view.leftOut.length || view.pages.some((p) => p.problem)) ? (
        <div className="bg-warning-surface border-b px-4 py-3 text-sm md:px-5" data-testid="left-out">
          <p>
            {plural(view.leftOut.length + view.pages.filter((p) => p.problem).length, 'page was', 'pages were')} omitted
            from the latest preview update
            {view.leftOut.length ? ` (not listed below: ${view.leftOut.join(', ')})` : ''}.{' '}
            <a className={link} href={siteHash(site.id, 'sources')}>
              Sources
            </a>{' '}
            can check a source.
          </p>
        </div>
      ) : null}
    </>
  );
}

/** Search, List | Tree, status, folder and source. */
export function PageFilterBar({
  view,
  filters,
  folders,
  sourcesWithPages,
  sourceName,
}: {
  view: SitePath['view'];
  filters: Filters;
  folders: string[];
  sourcesWithPages: string[];
  sourceName: (id: string) => string;
}) {
  const {
    query,
    setQuery,
    viewMode,
    chooseView,
    statusFilter,
    setStatusFilter,
    folderFilter,
    setFolderFilter,
    sourceFilter,
    setSourceFilter,
  } = filters;
  return (
    <>
      {view?.preview ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b px-4 py-3 md:px-5"
          role="group"
          aria-label="Filter pages"
        >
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
              placeholder="Find a page…"
              aria-label="Search pages"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div
            role="group"
            aria-label="View"
            className="bg-muted inline-flex rounded-md p-0.5"
            data-testid="view-toggle"
          >
            {(['list', 'tree'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                className={cn(
                  'min-h-8 cursor-pointer rounded px-3 text-sm font-medium',
                  viewMode === mode ? 'bg-background shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
                onClick={() => chooseView(mode)}
              >
                {mode === 'list' ? 'List' : 'Tree'}
              </button>
            ))}
          </div>
          <NativeSelect
            aria-label="Show"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value === 'all' ? 'all' : 'changed')}
          >
            <NativeSelectOption value="changed">Changed pages</NativeSelectOption>
            <NativeSelectOption value="all">All pages</NativeSelectOption>
          </NativeSelect>
          {folders.length ? (
            <NativeSelect aria-label="Folder" value={folderFilter} onChange={(e) => setFolderFilter(e.target.value)}>
              <NativeSelectOption value="">All folders</NativeSelectOption>
              {folders.map((folder) => (
                <NativeSelectOption key={folder} value={folder}>
                  {folder}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : null}
          {sourcesWithPages.length > 1 ? (
            <NativeSelect aria-label="Source" value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)}>
              <NativeSelectOption value="">All sources</NativeSelectOption>
              {sourcesWithPages.map((id) => (
                <NativeSelectOption key={id} value={id}>
                  {sourceName(id)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** The shown rows as a tree or a table, or why there are none. */
export function PageListView({
  site,
  view,
  visible,
  viewMode,
  needle,
  selected,
  setCleared,
  setSelected,
  sourceName,
  openPage,
  previewPage,
  pendingPages,
  label,
  toggle,
  nothingDiffers,
  statusFilter,
  setStatusFilter,
  waiting = 0,
}: {
  site: SiteView;
  view: SitePath['view'];
  visible: ReleasePage[];
  viewMode: 'list' | 'tree';
  needle: string;
  selected: string[];
  setCleared: (cleared: boolean) => void;
  setSelected: (next: string[] | ((list: string[]) => string[])) => void;
  sourceName: (id: string) => string;
  openPage: (id: string) => void;
  /** «Update this page» of a row (preview-page.ts). */
  previewPage: (page: ReleasePage) => void;
  pendingPages: Parameters<typeof PageTable>[0]['pending'];
  label: { short: string; long: string };
  toggle: (id: string, on: boolean) => void;
  nothingDiffers: boolean;
  statusFilter: 'changed' | 'all';
  setStatusFilter: (filter: 'changed' | 'all') => void;
  /** Pages waiting in the sources or fetched but not in the preview yet (step 1's count). */
  waiting?: number;
}) {
  return (
    <>
      {view?.preview ? (
        visible.length && viewMode === 'tree' ? (
          <PageTree
            pages={visible}
            searching={needle !== ''}
            selected={selected}
            onSelect={(next) => {
              setCleared(false);
              setSelected(next);
            }}
            sourceName={sourceName}
            onOpen={openPage}
            onPreview={previewPage}
            pending={pendingPages}
            sourceShort={label.short}
            siteId={site.id}
          />
        ) : visible.length ? (
          <PageTable
            pages={visible}
            selectAll={shownState(visible, selected)}
            onSelectAll={() => {
              setCleared(false);
              setSelected((list) => toggleShown(visible, list));
            }}
            sourceName={sourceName}
            isSelected={(id) => selected.includes(id)}
            onToggle={toggle}
            onOpen={openPage}
            onPreview={previewPage}
            pending={pendingPages}
            sourceShort={label.short}
          />
        ) : (
          <EmptyState
            testId="no-pages"
            className="md:px-5"
            {...(nothingDiffers ? { tone: 'ok' as const } : { tone: 'quiet' as const, icon: ICON.noMatch })}
          >
            {nothingDiffers ? 'No page differs from live.' : 'No page matches the filter.'}{' '}
            {nothingDiffers && waiting > 0 ? (
              <span data-testid="no-pages-waiting">
                {plural(waiting, 'page')} {waiting === 1 ? 'waits' : 'wait'} in step 1: update the preview to review{' '}
                {waiting === 1 ? 'it' : 'them'}.{' '}
              </span>
            ) : null}
            {statusFilter === 'changed' ? (
              <button type="button" className={textButton} onClick={() => setStatusFilter('all')}>
                Show all pages
              </button>
            ) : null}
          </EmptyState>
        )
      ) : null}
    </>
  );
}
