// Parts of the selected version on History: browsing it read-only (with a starting page) and its details.
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { ApiError } from '../../api/client';
import type { HistoryEntry, HistoryPageEntry, NamedVersion, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { formatWhen } from './format';

import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { disclosureClass, monoClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type PageList =
  | { state: 'loading' }
  | { state: 'done'; entries: HistoryPageEntry[]; next: string | null; total: number; hasRoot: boolean }
  | { state: 'unsupported' }
  | { state: 'failed'; message: string };

export type BrowsePages = ReturnType<typeof useBrowsePages>;

/** The pages of a version, where browsing it starts, and whether it can be browsed. */
export function useBrowsePages(site: SiteView, entry: HistoryEntry, browsable: boolean, opening: boolean) {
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
  return { pages, listed, start, setStart, loadPages, noPage, canBrowse };
}

/** «Browse version 3»: opens that version read-only, at its start page or the one chosen under Details. */
export function BrowseLink({
  entry,
  browse,
  opening,
  onBrowse,
}: {
  entry: HistoryEntry;
  browse: BrowsePages;
  opening: boolean;
  onBrowse: (path: string | null) => void;
}) {
  const label = entry.generation === null ? 'Browse this version' : `Browse version ${entry.generation}`;
  return (
    <button
      type="button"
      className={cn(textButtonClass, 'inline-flex items-center gap-1 underline')}
      disabled={!browse.canBrowse}
      onClick={() => onBrowse(browse.start)}
      data-testid="browse-version"
    >
      {opening ? 'Opening…' : label}
      <ICON.external className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function startText(browse: BrowsePages): string {
  const { pages, listed, start, noPage } = browse;
  if (pages.state === 'loading') return 'Reading the pages of this version…';
  if (pages.state === 'unsupported') {
    return 'Opens at the start page (/). This admin server cannot list the pages of a version.';
  }
  if (pages.state === 'failed')
    return `The pages of this version could not be listed (${pages.message}); it opens at /.`;
  if (noPage) return 'No page of this version can be opened.';
  const noRoot = listed && !listed.hasRoot ? ' (this version has no start page /)' : '';
  return `Starts at ${start}${noRoot}. Links stay in this version; pages it did not have are shown as missing.`;
}

/** Where browsing starts, and the choice of another starting page (under Details). */
export function StartPage({ browse }: { browse: BrowsePages }) {
  const { listed, start, setStart, loadPages } = browse;
  return (
    <div className="grid gap-1.5">
      <p className="text-muted-foreground text-xs" data-testid="browse-start">
        {startText(browse)}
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

/** The facts of a version for support: label / value rows in the small grid of the panel. */
const techClass = cn(
  'grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem]',
  '[&_dt]:text-muted-foreground [&_dd]:wrap-anywhere',
);

/** «Details», closed: stored files, the starting page, code, who asked and the IDs. */
export function TechnicalDetails({
  entry,
  named,
  children,
}: {
  entry: HistoryEntry;
  named: NamedVersion | undefined;
  children?: ReactNode;
}) {
  return (
    <details className={cn(disclosureClass, 'border-t pt-1')} data-testid="version-technical">
      <summary className="text-primary min-h-11 content-center underline underline-offset-4">Details</summary>
      {children}
      <dl className={techClass}>
        <dt>Code</dt>
        <dd className={monoClass}>{entry.codeRelease}</dd>
        {entry.requestedBy ? (
          <>
            <dt>By</dt>
            <dd>{entry.requestedBy}</dd>
          </>
        ) : null}
        <dt>Release</dt>
        <dd className={monoClass}>{entry.release}</dd>
        <dt>Content</dt>
        <dd className={monoClass}>{entry.contentRelease}</dd>
        {entry.rollbackTo ? (
          <>
            <dt>Made live again</dt>
            <dd className={monoClass}>{entry.rollbackTo}</dd>
          </>
        ) : null}
        {entry.pages.length ? (
          <>
            <dt>Page IDs</dt>
            <dd className={monoClass}>{entry.pages.join(', ')}</dd>
          </>
        ) : null}
        {entry.timeQuality === 'approximate' ? (
          <>
            <dt>Time</dt>
            <dd>Approximate: only the preparation time was recorded</dd>
          </>
        ) : null}
        {named ? (
          <>
            <dt>Named</dt>
            <dd>{formatWhen(named.namedAt)}</dd>
          </>
        ) : null}
      </dl>
    </details>
  );
}
