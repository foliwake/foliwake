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
import { type Generations, liveAgainAs } from './version-text';
import { VersionPanel } from './VersionPanel';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { disclosureClass, panelClass, textButtonClass } from '@/lib/classes';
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

/** The live version, and one a later rollback made live again, are live already: no action. */
const offersMakeLive = (entry: HistoryEntry, entries: HistoryEntry[]): boolean =>
  !entry.current && liveAgainAs(entry, entries) === null;

/** The selected version, or why it cannot be shown. */
export function SelectedVersion({
  site,
  entries,
  generations,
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
  entries: HistoryEntry[];
  generations: Generations;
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
          entries={entries}
          generations={generations}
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
          makeLive={offersMakeLive(selectedEntry, entries) ? makeLive(selectedEntry) : null}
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

/** "Find the version live at a time": closed under the list, with the zone of the time entered. */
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
    <details className={cn(disclosureClass, 'mt-2')} data-testid="find-at">
      <summary className="text-primary min-h-11 content-center underline underline-offset-4">
        Find the version live at a time
      </summary>
      <form className="grid gap-3" onSubmit={(e) => void findAt(e)} aria-label="Find the version live at a time">
        <div className="grid gap-1.5">
          <label className="text-sm font-medium" htmlFor="history-at">
            Date and time ({ZONE})
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="history-at"
              className="w-fit"
              type="datetime-local"
              step={60}
              value={when}
              onChange={(e) => setWhen(e.target.value)}
            />
            <Button type="submit" variant="outline" className="w-fit">
              Find version
            </Button>
          </div>
        </div>
        {at ? <FoundAt at={at} entries={entries} /> : null}
      </form>
    </details>
  );
}

function FoundAt({ at, entries }: { at: HistoryAt; entries: HistoryEntry[] }) {
  const entry = at.entry;
  const listed = entry !== null && entries.some((e) => e.release === entry.release);
  return (
    <div className="grid gap-1.5 text-sm" data-testid="history-at-result" data-release={entry?.release ?? undefined}>
      {entry ? (
        <p>
          At {formatWhen(at.time)} the live version was the one published {formatWhen(entry.liveFrom)} (
          {EVENTS[entry.event]}).
          {at.approximate
            ? ' The publication times this relies on are approximate (only the preparation time was recorded).'
            : ''}
          {!listed ? ' It is older than the versions listed; load older versions to select it.' : ''}
        </p>
      ) : (
        <p>{at.reason}</p>
      )}
    </div>
  );
}
