// The confirmation of making an earlier version live again (History's «Make live again…», the Undo of a
// publication), on the pattern of the publish dialog: which version and what happens (the lead), whether
// every page changes (a shared header or footer, or the code), each page and the code (RollbackPlan.tsx),
// and the guard: a version without pages is never «made live» here, it takes the site offline, and the question and
// the button say so; the live version the screen showed. The server refuses the rollback when live is another
// version by then (`expect.live`, as for the CLI), and this dialog already says so when live moved before
// it opened. The button names the version, and confirms exactly the release the plan was read for.
import { useEffect, useState } from 'react';

import type { RollbackChanges, RollbackTarget } from '../../api/core';
import { PlanChanges } from './RollbackPlan';
import { TAKE_OFFLINE, changesNothing, offlineText, redirectsText, takesOffline } from './texts';
import { useCore } from './use-live-change';

import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { monoClass } from '@/lib/classes';

export type Plan =
  { state: 'loading' } | { state: 'done'; plan: RollbackChanges } | { state: 'failed'; message: string };

export interface RollbackRequest {
  target: RollbackTarget;
  /** The live version the screen showed: the rollback is refused when live is another one. */
  expectLive: string;
  /** «Make version 3 live again?» */
  title: string;
  /** «From 2 Dec 15:30. It becomes version 9 on demo.foliwake.org.»: which version and what happens. */
  lead?: string;
  /** The button, naming the version: «Make version 3 live again». */
  confirmLabel: string;
  /** «version 3», for the result. */
  what: string;
}

/** `live`: the live release it is compared with; with another one the plan is read again. */
export function usePlan(siteId: string, target: RollbackTarget, live: string | null): Plan {
  const core = useCore();
  const [plan, setPlan] = useState<Plan>({ state: 'loading' });
  const key = JSON.stringify(target);
  useEffect(() => {
    let active = true;
    core.rollbackChanges(siteId, JSON.parse(key) as RollbackTarget).then(
      (value) => active && setPlan({ state: 'done', plan: value }),
      (e: unknown) => active && setPlan({ state: 'failed', message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      active = false;
    };
  }, [core, siteId, key, live]);
  return plan;
}

/** The plan was read for the release the request names (an Undo names the one before: any release). */
function planMatches(plan: RollbackChanges, target: RollbackTarget): boolean {
  return !('to' in target) || plan.to === target.to;
}

export function RollbackDialog({
  siteId,
  request,
  liveHost,
  onClose,
  onConfirm,
}: {
  siteId: string;
  request: RollbackRequest;
  liveHost: string;
  onClose: () => void;
  /** Runs the rollback to `to`, expecting `expectLive` on live; `kind`: whether it takes the site offline. */
  onConfirm: (to: string, expectLive: string, kind: 'rollback' | 'offline') => void;
}) {
  const plan = usePlan(siteId, request.target, request.expectLive);
  const ready = plan.state === 'done' && planMatches(plan.plan, request.target) ? plan.plan : null;
  const moved = ready !== null && ready.live !== request.expectLive;
  const allowed = ready !== null && !moved && !changesNothing(ready);
  const isOffline = ready !== null && allowed && takesOffline(ready);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl" data-testid="make-live-dialog" initialFocus="[data-cancel]">
        <DialogHeader>
          <DialogTitle>{isOffline ? `${TAKE_OFFLINE}?` : request.title}</DialogTitle>
          {request.lead && !isOffline ? (
            <p className="text-muted-foreground" data-testid="rollback-lead">
              {request.lead}
            </p>
          ) : null}
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          <PlanBody plan={plan} liveHost={liveHost} moved={moved} />
          {ready ? <PlanTechnical plan={ready} expectLive={request.expectLive} /> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" data-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={isOffline ? 'destructive' : 'default'}
            disabled={!allowed}
            data-testid="make-live-confirm"
            onClick={() => ready && onConfirm(ready.to, request.expectLive, isOffline ? 'offline' : 'rollback')}
          >
            {isOffline ? TAKE_OFFLINE : request.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PlanBody({ plan, liveHost, moved }: { plan: Plan; liveHost: string; moved: boolean }) {
  if (plan.state === 'loading') {
    return (
      <p className="flex items-center gap-2" data-testid="rollback-loading">
        <Spinner /> Comparing that version with live…
      </p>
    );
  }
  if (plan.state === 'failed') {
    return (
      <Alert variant="destructive" data-testid="rollback-plan-failed">
        <AlertDescription>
          <p>What would change could not be read: {plan.message}</p>
        </AlertDescription>
      </Alert>
    );
  }
  if (moved) {
    return (
      <Alert variant="warning" data-testid="rollback-live-moved">
        <AlertDescription>
          <p>Live changed since this screen read it (another publication or rollback). Close this and look again.</p>
        </AlertDescription>
      </Alert>
    );
  }
  if (changesNothing(plan.plan)) {
    return (
      <p data-testid="rollback-nothing">Live already shows exactly this version: nothing would change on {liveHost}.</p>
    );
  }
  if (takesOffline(plan.plan)) {
    const redirects = redirectsText(plan.plan);
    return (
      <p data-testid="rollback-offline">
        {offlineText(plan.plan)} {redirects}
      </p>
    );
  }
  return <PlanChanges plan={plan.plan} liveHost={liveHost} />;
}

/** What the server re-checks, for support: closed by default. */
function PlanTechnical({ plan, expectLive }: { plan: RollbackChanges; expectLive: string }) {
  return (
    <details className="text-xs" data-testid="rollback-technical">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">Details</summary>
      <p className="mt-1" data-testid="rollback-guard">
        A new version is made with the content and code of that one; every version stays in History. If live changes
        before you confirm, nothing is changed.
      </p>
      <p className="mt-1">
        Release <span className={monoClass}>{plan.to}</span> becomes live again, expecting live{' '}
        <span className={monoClass}>{expectLive}</span> (the same check as{' '}
        <span className={monoClass}>
          foliwake release rollback {plan.to} --expect {expectLive}
        </span>
        ).
      </p>
      <p className="mt-1">
        Code <span className={monoClass}>{plan.code.to}</span>
        {plan.code.changes ? (
          <>
            {' '}
            instead of <span className={monoClass}>{plan.code.live}</span>
          </>
        ) : null}
        .
      </p>
    </details>
  );
}
