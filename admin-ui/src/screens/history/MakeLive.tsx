// «Make live again…» on History: an earlier version made live again (content and code), as a new version,
// after a confirmation that says which version goes live, what it becomes and what changes
// (../live-change/RollbackDialog.tsx). The panel already says whether every page changes. Guarded by the
// live version History read (`page.head`): the server refuses it when live moved on since. Offered to roles
// that may roll back (`release.rollback`); shown disabled with the reason to the others. The result is one
// slot above the list (HistoryResult.tsx) with its Undo.
import type { RollbackChanges } from '../../api/core';
import type { HistoryEntry, HistoryPage, SiteView } from '../../api/types';
import { LiveMoved } from '../live-change/LiveMoved';
import { RollbackDialog, type RollbackRequest, usePlan } from '../live-change/RollbackDialog';
import { EveryPageLine } from '../live-change/RollbackPlan';
import {
  TAKE_OFFLINE,
  changesNothing,
  everyPageText,
  liveHostOf,
  offlineText,
  redirectsText,
  roleReason,
  takesOffline,
  versionName,
} from '../live-change/texts';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import { useQuestion } from '../live-change/use-question';
import { HistoryResult } from './HistoryResult';
import { dayTime } from './version-text';

import { PhoneActionBar } from '@/shell/ActionBar';
import { Button } from '@/components/ui/button';

const aboutOf = ({ expectLive }: RollbackRequest) => expectLive;

/** Why «Make live again» is not offered for `entry` (null: it is). */
function blockedReason(head: string | null, role: string | null, running: boolean): string | null {
  if (role) return role;
  if (running) return 'Another change to live is running; wait until it ends.';
  if (!head) return 'History could not tell which version is live now; reload History.';
  return null;
}

/** What the confirmation says: which version, from when, what it becomes and where. */
export function requestFor(
  target: Pick<HistoryEntry, 'release' | 'generation' | 'liveFrom'>,
  head: string,
  next: { generation: number | null; host: string },
  title?: string,
): RollbackRequest {
  const what = versionName(target.generation);
  const becomes = next.generation === null ? 'a new version' : `version ${next.generation}`;
  return {
    target: { to: target.release },
    expectLive: head,
    title: title ?? `Make ${what} live again?`,
    lead: `From ${dayTime(target.liveFrom)}. It becomes ${becomes} on ${next.host}.`,
    confirmLabel: `Make ${what} live again`,
    what,
  };
}

/** The version a new one gets: one more than the live version's. */
const nextGeneration = (entries: HistoryEntry[]): number | null => {
  const live = entries.find((e) => e.current)?.generation;
  return typeof live === 'number' ? live + 1 : null;
};

/** The live change of History: the action per version, the dialog and the result. */
export function useMakeLive(site: SiteView, page: HistoryPage | null, entries: HistoryEntry[], reload: () => void) {
  const core = useCore();
  const access = useSiteAccess(site.id);
  const live = useLiveChange(site.id, reload);
  const head = page?.head ?? null;
  const question = useQuestion<RollbackRequest>(head, aboutOf);
  const host = liveHostOf(site);
  const next = { generation: nextGeneration(entries), host };
  const reason = blockedReason(head, roleReason(access, 'release.rollback'), live.running);
  const confirm = (to: string, expectLive: string, kind: 'rollback' | 'offline') => {
    const what = question.request?.what ?? versionName(null);
    question.close();
    void live.start(kind, what, () => core.rollback(site.id, to, expectLive));
  };
  const ask = (entry: HistoryEntry) => head && question.ask(requestFor(entry, head, next));
  const actionFor = (entry: HistoryEntry) => (
    <MakeLiveAction
      key={entry.release}
      siteId={site.id}
      entry={entry}
      head={head}
      reason={reason}
      onOpen={() => ask(entry)}
    />
  );
  return { site, live, question, confirm, actionFor, entries, host };
}

export type MakeLiveState = ReturnType<typeof useMakeLive>;

/** What making `entry` live would change, in one line above the button (the dialog lists it all). */
function PlanLine({ plan }: { plan: RollbackChanges }) {
  const everyPage = everyPageText(plan);
  const count = plan.pages.length;
  if (takesOffline(plan)) return <p data-testid="make-live-offline">{offlineText(plan)}</p>;
  const text = changesNothing(plan)
    ? 'Live already shows this version.'
    : `${count} page${count === 1 ? '' : 's'} differ${count === 1 ? 's' : ''} from live.`;
  return (
    <p className="text-mark font-semibold" data-testid="make-live-diff">
      {everyPage ? <EveryPageLine text={everyPage} /> : text} {redirectsText(plan)}
    </p>
  );
}

function MakeLiveAction({
  siteId,
  entry,
  head,
  reason,
  onOpen,
}: {
  siteId: string;
  entry: HistoryEntry;
  /** The live release now. */
  head: string | null;
  reason: string | null;
  onOpen: () => void;
}) {
  const plan = usePlan(siteId, { to: entry.release }, head);
  const isOffline = plan.state === 'done' && takesOffline(plan.plan);
  const label = isOffline ? `${TAKE_OFFLINE}…` : `Make ${versionName(entry.generation)} live again…`;
  return (
    <div className="grid gap-2" data-testid="make-live">
      {plan.state === 'done' ? <PlanLine plan={plan.plan} /> : null}
      <Button
        type="button"
        size="lg"
        variant={isOffline ? 'outline' : 'default'}
        className="w-full max-md:hidden"
        disabled={reason !== null}
        onClick={onOpen}
        data-testid="make-live-button"
      >
        {isOffline ? label : 'Make live again…'}
      </Button>
      {reason ? (
        <p className="text-muted-foreground text-xs" data-testid="make-live-note">
          {reason}
        </p>
      ) : null}
      <PhoneActionBar>
        <Button
          type="button"
          variant={isOffline ? 'outline' : 'default'}
          className="min-h-11 flex-1"
          disabled={reason !== null}
          onClick={onOpen}
        >
          {label}
        </Button>
      </PhoneActionBar>
    </div>
  );
}

/** The result of a change made here, and the confirmation while it is open. */
export function MakeLiveOverlays({ state }: { state: MakeLiveState }) {
  const { site, live, question, confirm, entries, host } = state;
  const undo = (to: HistoryEntry, expectLive: string) =>
    question.ask(
      requestFor(
        to,
        expectLive,
        { generation: nextGeneration(entries), host },
        `Undo: make ${versionName(to.generation)} live again?`,
      ),
    );
  return (
    <>
      {live.change ? (
        <HistoryResult
          change={live.change}
          entries={entries}
          host={host}
          site={site}
          onUndo={undo}
          onDismiss={live.dismiss}
          onSettled={() => void live.reread()}
        />
      ) : null}
      {question.isClosed ? <LiveMoved /> : null}
      {question.request ? (
        <RollbackDialog
          siteId={site.id}
          request={question.request}
          liveHost={host}
          onClose={question.close}
          onConfirm={confirm}
        />
      ) : null}
    </>
  );
}
