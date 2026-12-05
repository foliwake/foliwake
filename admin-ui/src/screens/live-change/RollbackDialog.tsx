// The confirmation of making an earlier version live again (History's «Make this version live», the
// Undo of a publication), on the pattern of the publish dialog: what changes on live (each page, and
// the code), where (the live host), and the guard: the live version the screen showed. The server
// refuses the rollback when live is another version by then (`expect.live`, as for the CLI), and this
// dialog already says so when live moved before it opened.
import { useEffect, useState } from 'react';

import type { RollbackChanges, RollbackTarget } from '../../api/core';
import { plural } from '../shared';
import { changesNothing, codeChangeText, pageChangeText } from './texts';
import { useCore } from './use-live-change';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { monoClass } from '@/lib/classes';

type Plan = { state: 'loading' } | { state: 'done'; plan: RollbackChanges } | { state: 'failed'; message: string };

export interface RollbackRequest {
  target: RollbackTarget;
  /** The live version the screen showed: the rollback is refused when live is another one. */
  expectLive: string;
  /** «Make version 3 live again?» */
  title: string;
  /** The button: «Make version 3 live». */
  confirmLabel: string;
  /** «version 3», for the result. */
  what: string;
}

function usePlan(siteId: string, target: RollbackTarget): Plan {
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
  }, [core, siteId, key]);
  return plan;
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
  /** Runs the rollback to `to`, expecting `expectLive` on live. */
  onConfirm: (to: string, expectLive: string) => void;
}) {
  const plan = usePlan(siteId, request.target);
  const ready = plan.state === 'done' ? plan.plan : null;
  const moved = ready !== null && ready.live !== request.expectLive;
  const allowed = ready !== null && !moved && !changesNothing(ready);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl" data-testid="make-live-dialog" initialFocus="[data-cancel]">
        <DialogHeader>
          <DialogTitle>{request.title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          <PlanBody plan={plan} liveHost={liveHost} moved={moved} />
          <p className="text-muted-foreground text-xs" data-testid="rollback-guard">
            This makes a new version with the content and code of that one; every version stays in History. If live
            changes before you confirm, nothing is changed.
          </p>
          {ready ? <PlanTechnical plan={ready} expectLive={request.expectLive} /> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" data-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!allowed}
            data-testid="make-live-confirm"
            onClick={() => ready && onConfirm(ready.to, request.expectLive)}
          >
            <ICON.rollback aria-hidden="true" />
            {request.confirmLabel}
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
  return <PlanChanges plan={plan.plan} liveHost={liveHost} />;
}

function PlanChanges({ plan, liveHost }: { plan: RollbackChanges; liveHost: string }) {
  if (changesNothing(plan)) {
    return (
      <p data-testid="rollback-nothing">Live already shows exactly this version: nothing would change on {liveHost}.</p>
    );
  }
  return (
    <div className="grid gap-3" data-testid="rollback-changes">
      <p>
        On {liveHost}, {plan.pages.length ? plural(plan.pages.length, 'page') : 'no page'}{' '}
        {plan.pages.length === 1 ? 'changes' : 'change'}. Other pages stay as they are.
      </p>
      {plan.pages.length ? (
        <ul className="bg-muted/50 grid max-h-56 gap-1 overflow-y-auto rounded-md border p-2">
          {plan.pages.map((page) => (
            <li key={page.id} data-change={page.change}>
              <span className="font-medium">{page.title ?? page.path}</span>{' '}
              <span className="text-muted-foreground font-mono text-xs">{page.path}</span> {pageChangeText(page)}
            </li>
          ))}
        </ul>
      ) : null}
      <p data-testid="rollback-code" data-code-changes={String(plan.code.changes)}>
        {codeChangeText(plan.code)}
      </p>
    </div>
  );
}

/** What the server re-checks, for support: closed by default. */
function PlanTechnical({ plan, expectLive }: { plan: RollbackChanges; expectLive: string }) {
  return (
    <details className="text-xs" data-testid="rollback-technical">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">Technical details</summary>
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
