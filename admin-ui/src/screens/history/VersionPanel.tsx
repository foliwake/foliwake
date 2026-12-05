// The selected version on History: its time and name, browsing, making it live again, naming and the file check.
import type { ReactNode } from 'react';

import type { HistoryAvailability, HistoryEntry, NamedVersion, SiteView } from '../../api/types';
import { EVENTS, formatWhen, versionPrefix } from './format';
import { Availability } from './VersionLists';
import { BrowseVersion, TechnicalDetails } from './VersionDetails';

import { ICON } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { panelClass, textButtonClass } from '@/lib/classes';

export function VersionPanel({
  site,
  entry,
  named,
  canName,
  browsable,
  opening,
  availability,
  onCheck,
  onBrowse,
  onName,
  onRemoveName,
  makeLive,
}: {
  site: SiteView;
  entry: HistoryEntry;
  named: NamedVersion | undefined;
  canName: boolean;
  browsable: boolean;
  opening: boolean;
  availability: HistoryAvailability | 'checking' | { error: string } | undefined;
  onCheck: () => void;
  onBrowse: (path: string | null) => void;
  onName: () => void;
  onRemoveName: () => void;
  /** «Make this version live» (MakeLive.tsx), or why it is not offered. */
  makeLive: ReactNode;
}) {
  return (
    <section
      className={panelClass}
      aria-labelledby="version-title"
      data-testid="version-panel"
      data-release={entry.release}
    >
      {named ? (
        <>
          <Badge variant="good">
            <ICON.name aria-hidden="true" />
            Named version
          </Badge>
          <h2 id="version-title" className="wrap-anywhere" data-testid="version-name">
            {named.name}
          </h2>
          <p className="text-muted-foreground">Published {formatWhen(entry.liveFrom)}</p>
        </>
      ) : (
        <h2 id="version-title">{formatWhen(entry.liveFrom)}</h2>
      )}
      <p className="text-muted-foreground" data-testid="version-event">
        {versionPrefix(entry)}
        {EVENTS[entry.event]}
        {entry.timeQuality === 'approximate' ? ' · approximate time: only the preparation time was recorded' : ''}
        {entry.current ? ' · live now' : entry.liveUntil ? ` · live until ${formatWhen(entry.liveUntil)}` : ''}
      </p>
      {browsable ? (
        <BrowseVersion site={site} entry={entry} browsable={browsable} opening={opening} onBrowse={onBrowse} />
      ) : null}
      {makeLive}
      <div className="my-1 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={!canName}
          onClick={onName}
          data-testid="name-version"
        >
          {named ? 'Rename' : 'Name this version'}
        </button>
        {named ? (
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            disabled={!canName}
            onClick={onRemoveName}
            data-testid="remove-name"
          >
            Remove name
          </button>
        ) : null}
      </div>
      <p className="mt-4 text-xs">
        <Availability result={availability} />{' '}
        <button type="button" className={textButtonClass} onClick={onCheck}>
          Check that every file of this version is still stored
        </button>
      </p>
      <p className="text-muted-foreground text-xs">
        Browsing an old version never changes the website, the preview or any content source; only «Make this version
        live» does, after you confirm it. A name is only a label: it does not keep stored files.
      </p>
      <TechnicalDetails entry={entry} named={named} />
    </section>
  );
}
