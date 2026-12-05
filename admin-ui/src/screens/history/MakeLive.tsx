// «Make this version live» on History: an earlier version made live again (content and code), as a new
// version, after a confirmation that shows what changes (../live-change/RollbackDialog.tsx). Guarded by
// the live version History read (`page.head`): the server refuses it when live moved on since. Offered
// to roles that may roll back (`release.rollback`); shown disabled with the reason to the others.
import { useState } from 'react';

import type { HistoryEntry, HistoryPage, SiteView } from '../../api/types';
import { LiveChangeResult } from '../live-change/LiveChangeResult';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason, versionName } from '../live-change/texts';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import { formatWhen } from './format';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';

/** Why «Make this version live» is not offered for `entry` (null: it is). */
function blockedReason(entry: HistoryEntry, head: string | null, role: string | null, running: boolean): string | null {
  if (entry.current) return 'This version is live now.';
  if (role) return role;
  if (running) return 'Another change to live is running; wait until it ends.';
  if (!head) return 'History could not tell which version is live now; reload History.';
  return null;
}

function requestFor(entry: HistoryEntry, head: string): RollbackRequest {
  const what = versionName(entry.generation);
  return {
    target: { to: entry.release },
    expectLive: head,
    title: `Make ${what} (${formatWhen(entry.liveFrom)}) live again?`,
    confirmLabel: `Make ${what} live`,
    what,
  };
}

/** The live change of History: the action per version, the dialog and the result. */
export function useMakeLive(site: SiteView, page: HistoryPage | null, reload: () => void) {
  const core = useCore();
  const access = useSiteAccess(site.id);
  const live = useLiveChange(site.id, reload);
  const [request, setRequest] = useState<RollbackRequest | null>(null);
  const head = page?.head ?? null;
  const role = roleReason(access, 'release.rollback');
  const confirm = (to: string, expectLive: string) => {
    const what = request?.what ?? versionName(null);
    setRequest(null);
    void live.start('rollback', what, () => core.rollback(site.id, to, expectLive));
  };
  const actionFor = (entry: HistoryEntry) => {
    const reason = blockedReason(entry, head, role, live.running);
    const open = () => head && setRequest(requestFor(entry, head));
    return <MakeLiveAction reason={reason} current={entry.current} onOpen={open} />;
  };
  return { site, live, request, setRequest, confirm, actionFor };
}

function MakeLiveAction({ reason, current, onOpen }: { reason: string | null; current: boolean; onOpen: () => void }) {
  if (current) return null;
  return (
    <div className="grid gap-1" data-testid="make-live">
      <Button
        type="button"
        className="w-fit"
        disabled={reason !== null}
        onClick={onOpen}
        data-testid="make-live-button"
      >
        <ICON.rollback aria-hidden="true" />
        Make this version live
      </Button>
      <p className="text-muted-foreground text-xs" data-testid="make-live-note">
        {reason ?? 'Its pages and frontend code go live again as a new version; you confirm what changes first.'}
      </p>
    </div>
  );
}

/** The result of a change made here, and the confirmation while it is open. */
export function MakeLiveOverlays({ state }: { state: ReturnType<typeof useMakeLive> }) {
  const { site, live, request, setRequest, confirm } = state;
  return (
    <>
      {live.change ? (
        <LiveChangeResult change={live.change} liveUrl={site.addresses?.liveUrl ?? null} onDismiss={live.dismiss} />
      ) : null}
      {request ? (
        <RollbackDialog
          siteId={site.id}
          request={request}
          liveHost={liveHostOf(site)}
          onClose={() => setRequest(null)}
          onConfirm={confirm}
        />
      ) : null}
    </>
  );
}
