// Parts of the selected version on History: opening it read-only (with a starting page) and its technical details.
import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '../../api/client';
import type { HistoryEntry, HistoryPageEntry, NamedVersion, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { formatWhen } from './format';

import { buttonVariants } from '@/components/ui/button';
import { disclosureClass, monoClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type PageList =
  | { state: 'loading' }
  | { state: 'done'; entries: HistoryPageEntry[]; next: string | null; total: number; hasRoot: boolean }
  | { state: 'unsupported' }
  | { state: 'failed'; message: string };

/** "The complete website at this point": opens the version read-only, at its start page or a chosen one. */
export function BrowseVersion({
  site,
  entry,
  browsable,
  opening,
  onBrowse,
}: {
  site: SiteView;
  entry: HistoryEntry;
  browsable: boolean;
  opening: boolean;
  onBrowse: (path: string | null) => void;
}) {
  const { api } = useApp();
  const [pages, setPages] = useState<PageList>({ state: 'loading' });
  const [start, setStart] = useState<string | null>(null);

  const loadPages = useCallback(
    async (cursor: string | null) => {
      try {
        const result = await api.historyPages(site.id, entry.release, cursor);
        setPages((old) => {
          const before = cursor && old.state === 'done' ? old.entries : [];
          return {
            state: 'done',
            entries: [...before, ...result.entries],
            next: result.next,
            total: result.total,
            hasRoot: result.hasRoot,
          };
        });
        // Without `/` in this version, start at its first page that can be opened.
        if (!cursor) setStart(result.hasRoot ? '/' : (result.entries.find((p) => p.openable)?.path ?? null));
      } catch (e) {
        // An admin server without the page listing answers "No such API route" (NOT_FOUND).
        if (e instanceof ApiError && e.code === 'NOT_FOUND') setPages({ state: 'unsupported' });
        else setPages({ state: 'failed', message: e instanceof Error ? e.message : String(e) });
      }
    },
    [api, site.id, entry.release],
  );
  useEffect(() => {
    if (browsable) void loadPages(null);
  }, [browsable, loadPages]);

  const listed = pages.state === 'done' ? pages : null;
  const noPage = listed !== null && !listed.hasRoot && start === null;
  const canBrowse = browsable && !opening && !noPage && pages.state !== 'loading';

  return (
    <div className="bg-muted/50 my-4 grid gap-2 rounded-lg p-4">
      <strong>The complete website at this point</strong>
      <p className="text-muted-foreground text-xs">
        With the frontend used at publication. Moving between pages keeps you in this version.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonVariants()}
          disabled={!canBrowse}
          onClick={() => onBrowse(start)}
          data-testid="browse-version"
        >
          {opening ? 'Opening…' : 'Open website'}
        </button>
      </div>
      <p className="text-muted-foreground text-xs" data-testid="browse-start">
        {pages.state === 'loading'
          ? 'Reading the pages of this version…'
          : pages.state === 'unsupported'
            ? 'Opens at the start page (/). This admin server cannot list the pages of a version; a version without a start page shows that the page is not in it.'
            : pages.state === 'failed'
              ? `The pages of this version could not be listed (${pages.message}); it opens at the start page (/).`
              : noPage
                ? 'No page of this version can be opened.'
                : `Starts at ${start}${listed && !listed.hasRoot ? ' (this version has no start page /)' : ''}. Every link stays in this version; pages it did not have are shown as missing, never as today’s content.`}
      </p>
      {listed && listed.entries.length > 0 ? (
        <details className={disclosureClass} data-testid="choose-page">
          <summary>Choose a starting page ({listed.total})</summary>
          <fieldset className="grid max-h-80 gap-1.5 overflow-auto text-sm">
            <legend className="sr-only">Starting page</legend>
            {listed.entries.map((p) => (
              <label key={p.path} className={cn('flex items-start gap-2', !p.openable && 'text-muted-foreground')}>
                <input
                  type="radio"
                  className="accent-primary mt-0.5 size-4"
                  name="history-start"
                  value={p.path}
                  checked={start === p.path}
                  disabled={!p.openable}
                  onChange={() => setStart(p.path)}
                />
                <span>
                  {p.title ?? p.path} <span className={cn(monoClass, 'text-muted-foreground')}>{p.path}</span>
                  {!p.openable ? (
                    <small className="text-muted-foreground"> — this address cannot be opened safely</small>
                  ) : null}
                </span>
              </label>
            ))}
          </fieldset>
          {listed.next ? (
            <button
              type="button"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              onClick={() => void loadPages(listed.next)}
            >
              More pages
            </button>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}

export function TechnicalDetails({ entry, named }: { entry: HistoryEntry; named: NamedVersion | undefined }) {
  return (
    <details className={disclosureClass} data-testid="version-technical">
      <summary>Technical details</summary>
      <dl className={reviewListClass}>
        <div>
          <dt>Release</dt>
          <dd className={monoClass}>{entry.release}</dd>
        </div>
        <div>
          <dt>Content</dt>
          <dd className={monoClass}>{entry.contentRelease}</dd>
        </div>
        <div>
          <dt>Code</dt>
          <dd className={monoClass}>{entry.codeRelease}</dd>
        </div>
        {entry.generation !== null ? (
          <div>
            <dt>Generation</dt>
            <dd className={monoClass}>{entry.generation}</dd>
          </div>
        ) : null}
        {entry.rollbackTo ? (
          <div>
            <dt>Rolled back to</dt>
            <dd className={monoClass}>{entry.rollbackTo}</dd>
          </div>
        ) : null}
        {entry.pages.length ? (
          <div>
            <dt>Pages changed</dt>
            <dd className={monoClass}>{entry.pages.join(', ')}</dd>
          </div>
        ) : null}
        {entry.requestedBy ? (
          <div>
            <dt>Requested by</dt>
            <dd>{entry.requestedBy}</dd>
          </div>
        ) : null}
        {named ? (
          <div>
            <dt>Named</dt>
            <dd>{formatWhen(named.namedAt)}</dd>
          </div>
        ) : null}
      </dl>
    </details>
  );
}
