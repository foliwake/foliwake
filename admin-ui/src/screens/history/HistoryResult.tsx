// The result slot of History, above the versions: one line, the newest result only. While the change runs,
// when it is refused or when its outcome is unknown, it is the shared result (LiveChangeResult.tsx); once it
// succeeds it says which version is live and which one is back, with «Undo: make version 8 live», which
// opens the same confirmation for the version that was live before. Without pages that one is not «made live».
import { Check as Done } from 'lucide-react';

import type { HistoryEntry, SiteView } from '../../api/types';
import { isActive } from '../../operation-state';
import { LiveChangeResult } from '../live-change/LiveChangeResult';
import { takesOffline, versionName } from '../live-change/texts';
import type { LiveChange } from '../live-change/use-live-change';
import { isEmpty, timeOf } from './version-text';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** «Version 9 is live: version 3 is back on demo.foliwake.org at 10:04.» */
export function madeLiveText(change: LiveChange, generation: number | null, host: string, at: string | null): string {
  const now = generation === null ? 'A new version is live' : `Version ${generation} is live`;
  const when = at ? ` at ${timeOf(at)}` : '';
  if (change.kind === 'offline') return `The site went offline${when}: ${change.what} has no pages.`;
  return `${now}: ${change.what} is back on ${host}${when}.`;
}

/** `live`: the version that is undone. Without pages in the one before, that is not «made live». */
function undoLabel(before: HistoryEntry, live: HistoryEntry | undefined): string {
  const counts = { pagesNow: live?.livePages ?? null, pagesAfter: before.livePages ?? null };
  return takesOffline(counts) ? 'Undo: take the site offline' : `Undo: make ${versionName(before.generation)} live`;
}

export function HistoryResult({
  change,
  entries,
  host,
  site,
  onUndo,
  onDismiss,
  onSettled,
}: {
  change: LiveChange;
  entries: HistoryEntry[];
  host: string;
  site: SiteView;
  /** Opens the confirmation to make `to` live again, expecting `expectLive` on live. */
  onUndo: (to: HistoryEntry, expectLive: string) => void;
  onDismiss: () => void;
  onSettled: () => void;
}) {
  const { operation } = change;
  const result = operation?.result ?? null;
  const live = entries.find((entry) => entry.current);
  const done = operation !== null && !isActive(operation) && operation.state === 'succeeded';
  if (!done || !result || result.state === 'noop' || change.error) {
    return (
      <LiveChangeResult
        change={change}
        liveUrl={live && isEmpty(live) ? null : (site.addresses?.liveUrl ?? null)}
        onDismiss={onDismiss}
        onSettled={onSettled}
      />
    );
  }
  const before = entries.find((e) => e.release === result.previousSiteRelease) ?? null;
  const text = madeLiveText(change, result.generation, host, operation.finishedAt ?? null);
  return (
    <div
      className={cn(
        'bg-info-surface border-success/35 mb-4 flex flex-wrap items-center gap-3',
        'rounded-xl border py-2.5 pr-3 pl-4',
      )}
      role="status"
      data-testid="live-change-result"
      data-kind={change.kind}
      data-state="succeeded"
    >
      <Done className="text-success size-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-[1_1_16rem]" data-testid="live-change-version">
        {text}
      </p>
      {before && result.siteRelease ? (
        <Button
          type="button"
          variant="outline"
          className="ml-auto max-md:ml-0 max-md:min-h-11"
          onClick={() => onUndo(before, result.siteRelease!)}
          data-testid="history-undo"
        >
          {undoLabel(before, live)}
        </Button>
      ) : (
        <Button type="button" variant="link" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </div>
  );
}
