// The selected version on History: its number, when it was live, what it did, and the one primary action,
// «Make live again…» (MakeLive.tsx), with what that would change. «Browse version 3» and «Name…» are quiet
// links; stored files, the starting page, code and IDs are under Details. The live version, and a version a
// later rollback made live again, carry the stamp instead of the action.
import type { ReactNode } from 'react';

import type { HistoryAvailability, HistoryEntry, NamedVersion, SiteView } from '../../api/types';
import { formatWhen } from './format';
import { dayTime, isEmpty, liveAgainAs, pageList, type Generations, versionTitle } from './version-text';
import { Availability } from './VersionLists';
import { BrowseLink, StartPage, TechnicalDetails, useBrowsePages } from './VersionDetails';

import { ICON } from '@/components/icons';
import { panelClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface PanelProps {
  site: SiteView;
  entry: HistoryEntry;
  entries: HistoryEntry[];
  generations: Generations;
  named: NamedVersion | undefined;
  canName: boolean;
  browsable: boolean;
  opening: boolean;
  availability: HistoryAvailability | 'checking' | { error: string } | undefined;
  onCheck: () => void;
  onBrowse: (path: string | null) => void;
  onName: () => void;
  onRemoveName: () => void;
  /** «Make live again…» with what it changes (MakeLive.tsx), or why it is not offered. */
  makeLive: ReactNode;
}

/** The pressed stamp of a live version: «Live · version 8», «Live as version 9». */
function Stamp({ children }: { children: ReactNode }) {
  return (
    <p
      className={cn(
        'text-success border-success absolute top-5 right-5 -rotate-3 rounded-[3px] border-2 px-2 py-0.5',
        'text-xs font-bold tracking-[0.12em] uppercase',
        'shadow-[inset_0_0_0_2px_var(--card),inset_0_0_0_3px_var(--success)]',
      )}
      data-testid="version-stamp"
    >
      {children}
    </p>
  );
}

function liveLine(entry: HistoryEntry, again: HistoryEntry | null): ReactNode {
  if (isEmpty(entry)) return entry.current ? 'nothing is live' : null;
  if (entry.current) {
    const uncounted = entry.livePages === null ? '; how many pages it has is not known' : '';
    return <span className="text-success font-semibold">live now{uncounted}</span>;
  }
  if (again) {
    const as = again.generation === null ? 'live again' : `live again as version ${again.generation}`;
    return <span className="text-success font-semibold">{as}</span>;
  }
  return entry.liveUntil ? `live until ${dayTime(entry.liveUntil)}` : null;
}

function stampText(entry: HistoryEntry, again: HistoryEntry | null): string | null {
  if (isEmpty(entry)) return null;
  if (entry.current) return entry.generation === null ? 'Live' : `Live · version ${entry.generation}`;
  if (again) return again.generation === null ? 'Live again' : `Live as version ${again.generation}`;
  return null;
}

function Figure({ entry, again }: { entry: HistoryEntry; again: HistoryEntry | null }) {
  const line = liveLine(entry, again);
  return (
    <div>
      {entry.generation !== null ? (
        <p className="font-display mt-0.5 mb-1 text-[3.25rem] leading-none max-md:text-[2.5rem]" aria-hidden="true">
          {entry.generation}
        </p>
      ) : null}
      <p className="text-muted-foreground" data-testid="version-event" title={formatWhen(entry.liveFrom)}>
        {dayTime(entry.liveFrom)}
        {line ? <> · {line}</> : null}
      </p>
    </div>
  );
}

function Links({
  named,
  canName,
  onName,
  onRemoveName,
  children,
}: {
  named: NamedVersion | undefined;
  canName: boolean;
  onName: () => void;
  onRemoveName: () => void;
  children: ReactNode;
}) {
  const quiet = cn(textButtonClass, 'underline');
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
      {children}
      <button type="button" className={quiet} disabled={!canName} onClick={onName} data-testid="name-version">
        {named ? 'Rename…' : 'Name…'}
      </button>
      {named ? (
        <button type="button" className={quiet} disabled={!canName} onClick={onRemoveName} data-testid="remove-name">
          Remove name
        </button>
      ) : null}
    </div>
  );
}

function StoredFiles({ availability, onCheck }: Pick<PanelProps, 'availability' | 'onCheck'>) {
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs">
      <Availability result={availability} />
      <button type="button" className={textButtonClass} onClick={onCheck}>
        Check that every file of this version is still stored
      </button>
    </p>
  );
}

export function VersionPanel(props: PanelProps) {
  const { site, entry, entries, generations, named, browsable, opening, onBrowse, makeLive } = props;
  const browse = useBrowsePages(site, entry, browsable, opening);
  const again = liveAgainAs(entry, entries);
  const stamp = stampText(entry, again);
  const pages = pageList(entry.pages);
  const label = entry.generation === null ? formatWhen(entry.liveFrom) : `Version ${entry.generation}`;
  return (
    <section
      className={cn(panelClass, 'relative overflow-hidden')}
      aria-labelledby="version-title"
      data-testid="version-panel"
      data-release={entry.release}
    >
      <h2 id="version-title" className="text-muted-foreground text-[0.8125rem] font-semibold">
        <span className="sr-only">{label}</span>
        <span aria-hidden="true">Version</span>
      </h2>
      {stamp ? <Stamp>{stamp}</Stamp> : null}
      <Figure entry={entry} again={again} />
      {named ? (
        <p
          className="text-primary inline-flex items-center gap-1.5 font-semibold wrap-anywhere"
          data-testid="version-name"
        >
          <ICON.name className="size-4 shrink-0" aria-hidden="true" />
          {named.name}
        </p>
      ) : null}
      <p data-testid="version-what">
        {versionTitle(entry, generations)}
        {pages ? `: ${pages}` : ''}.
      </p>
      {makeLive}
      <Links named={named} canName={props.canName} onName={props.onName} onRemoveName={props.onRemoveName}>
        {browsable ? <BrowseLink entry={entry} browse={browse} opening={opening} onBrowse={onBrowse} /> : null}
      </Links>
      <TechnicalDetails entry={entry} named={named}>
        <StoredFiles availability={props.availability} onCheck={props.onCheck} />
        {browsable ? <StartPage browse={browse} /> : null}
      </TechnicalDetails>
    </section>
  );
}
