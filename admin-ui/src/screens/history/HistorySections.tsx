// Sections of History around the lists: notices, the selected version and "What was live at…".
import type { FormEvent, ReactNode } from 'react';

import type {
  HistoryAt,
  HistoryAvailability,
  HistoryEntry,
  HistoryPage,
  NamedVersion,
  SiteView,
} from '../../api/types';
import { EVENTS, ZONE, formatWhen } from './format';
import type { Editing, Fetched, Names } from './useVersions';
import { VersionPanel } from './VersionPanel';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { panelClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function HistoryNotices({
  page,
  browsable,
  error,
  names,
  notice,
  setNotice,
}: {
  page: HistoryPage | null;
  browsable: boolean;
  error: string | null;
  names: Names;
  notice: string | null;
  setNotice: (notice: string | null) => void;
}) {
  return (
    <>
      {page && !browsable ? (
        <Note title="This site cannot be browsed in history." warning>
          {page.problem}
        </Note>
      ) : null}
      {error ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert">
          {error}
        </div>
      ) : null}
      {names.state === 'failed' ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="names-failed">
          Version names could not be read: {names.message} All publications are still listed.
        </div>
      ) : null}
      {notice ? (
        <div
          className="bg-accent border-primary/40 mb-4 border-l-4 p-3 text-xs wrap-anywhere"
          role="status"
          data-testid="names-notice"
        >
          {notice}{' '}
          <button type="button" className={textButtonClass} onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      ) : null}
    </>
  );
}

/** The selected version, or why it cannot be shown. */
export function SelectedVersion({
  site,
  selectedEntry,
  selectedName,
  namesReady,
  browsable,
  opening,
  checks,
  check,
  browse,
  setEditing,
  fetchedSelected,
  routeRelease,
  loading,
  page,
  makeLive,
}: {
  site: SiteView;
  selectedEntry: HistoryEntry | null;
  selectedName: NamedVersion | undefined;
  namesReady: boolean;
  browsable: boolean;
  opening: boolean;
  checks: Record<string, HistoryAvailability | 'checking' | { error: string }>;
  check: (release: string) => Promise<void>;
  browse: (release: string, path: string | null) => Promise<void>;
  setEditing: (editing: Editing | null) => void;
  fetchedSelected: Fetched | undefined;
  routeRelease: string | null;
  loading: boolean;
  page: HistoryPage | null;
  makeLive: (entry: HistoryEntry) => ReactNode;
}) {
  return (
    <>
      {selectedEntry ? (
        <VersionPanel
          key={selectedEntry.release}
          site={site}
          entry={selectedEntry}
          named={selectedName}
          canName={namesReady}
          browsable={browsable}
          opening={opening}
          availability={checks[selectedEntry.release]}
          onCheck={() => void check(selectedEntry.release)}
          onBrowse={(path) => void browse(selectedEntry.release, path)}
          onName={() =>
            setEditing({
              kind: 'name',
              release: selectedEntry.release,
              liveFrom: selectedEntry.liveFrom,
              current: selectedName ?? null,
            })
          }
          onRemoveName={() => selectedName && setEditing({ kind: 'remove', version: selectedName })}
          makeLive={makeLive(selectedEntry)}
        />
      ) : selectedName && fetchedSelected?.state === 'failed' ? (
        <section
          className={panelClass}
          data-testid="version-unavailable"
          data-release={selectedName.release}
          aria-labelledby="unavailable-title"
        >
          <Badge variant="warning">
            <ICON.name aria-hidden="true" />
            Named version · unavailable
          </Badge>
          <h2 id="unavailable-title" className="wrap-anywhere">
            {selectedName.name}
          </h2>
          <p className="text-muted-foreground">Published {formatWhen(selectedName.liveFrom)}</p>
          <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert">
            This version cannot be opened right now. {fetchedSelected.message}
          </div>
          <p className="text-muted-foreground text-xs">
            The name is only a label. It never kept the stored files of this version; removing the name changes nothing
            else.
          </p>
          <div className="my-1 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={buttonVariants({ variant: 'outline' })}
              onClick={() =>
                setEditing({
                  kind: 'name',
                  release: selectedName.release,
                  liveFrom: selectedName.liveFrom,
                  current: selectedName,
                })
              }
            >
              Rename
            </button>
            <button
              type="button"
              className={buttonVariants({ variant: 'outline' })}
              onClick={() => setEditing({ kind: 'remove', version: selectedName })}
            >
              Remove name
            </button>
          </div>
        </section>
      ) : selectedName && (fetchedSelected?.state === 'loading' || !fetchedSelected) ? (
        <section className={panelClass}>
          <p className="text-muted-foreground">Reading this version…</p>
        </section>
      ) : routeRelease && !loading && page ? (
        <section className={panelClass}>
          <p>
            That version is not in the loaded list.{' '}
            {page.next ? 'Load older versions, or choose another one.' : 'Choose another version.'}
          </p>
        </section>
      ) : null}
    </>
  );
}

/** "What was live at…": the version live at a date and time. */
export function FindAt({
  findAt,
  when,
  setWhen,
  at,
  entries,
}: {
  findAt: (event: FormEvent) => Promise<void>;
  when: string;
  setWhen: (when: string) => void;
  at: HistoryAt | null;
  entries: HistoryEntry[];
}) {
  return (
    <form
      className={cn(panelClass, 'mt-5')}
      onSubmit={(e) => void findAt(e)}
      aria-label="Find the version live at a time"
    >
      <h2>What was live at…</h2>
      <div className="grid gap-1.5">
        <label className="text-sm font-medium" htmlFor="history-at">
          Date and time ({ZONE})
        </label>
        <Input
          id="history-at"
          className="w-fit"
          type="datetime-local"
          step={60}
          value={when}
          onChange={(e) => setWhen(e.target.value)}
        />
      </div>
      <Button type="submit" variant="outline" className="w-fit">
        Find version
      </Button>
      {at ? (
        <div
          className="grid gap-1.5 text-sm"
          data-testid="history-at-result"
          data-release={at.entry?.release ?? undefined}
        >
          {at.entry ? (
            <p>
              At {formatWhen(at.time)} the live version was the one published {formatWhen(at.entry.liveFrom)} (
              {EVENTS[at.entry.event]}).
              {at.approximate
                ? ' The publication times this relies on are approximate (only the preparation time was recorded).'
                : ''}
              {!entries.some((e) => e.release === at.entry!.release)
                ? ' It is older than the versions listed; load older versions to select it.'
                : ''}
            </p>
          ) : (
            <p>{at.reason}</p>
          )}
        </div>
      ) : null}
    </form>
  );
}
