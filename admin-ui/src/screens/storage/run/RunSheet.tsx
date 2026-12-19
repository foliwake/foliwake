// The frame of the move on the Storage tab: the same sheet as the summary (a body, then a foot with the
// action), and the parts every state of the run shares: what publishing does meanwhile, and an action that
// was refused.
import type { ReactNode } from 'react';

import type { MoveAction } from './use-storage-move';
import type { MoveView } from '../../../api/storage-move-types';
import { placeName } from './run-texts';

import { ICON } from '@/components/icons';
import { panelClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface RunSheetProps {
  move: MoveView;
  children: ReactNode;
  foot: ReactNode;
}

export function RunSheet({ move, children, foot }: RunSheetProps) {
  return (
    <section
      className={cn(panelClass, 'gap-0 p-0')}
      aria-label="Storage move"
      data-testid="move-run"
      data-state={move.state}
      data-paused-publishing={move.pausePublishing ? 'true' : 'false'}
    >
      <div className="grid gap-4 p-5 max-sm:p-4">{children}</div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-5 py-4 max-sm:px-4">{foot}</div>
    </section>
  );
}

/** What publishing does while the move runs: it goes on, or it waits because the owner paused it. */
export function PublishingWhileRunning({ site, move }: { site: string; move: MoveView }) {
  const serving = placeName(move, move.serving);
  if (move.pausePublishing) {
    return (
      <p
        className="bg-warning-surface flex items-start gap-2 rounded-md px-3 py-2.5 text-sm"
        data-testid="move-publishing"
      >
        <ICON.access className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          <strong>Publishing is paused for the move.</strong> Previews, publishing, rollbacks, code releases and branch
          previews of {site} wait until it ends or is stopped. Visitors get pages from {serving}.
        </span>
      </p>
    );
  }
  return (
    <p className="text-muted-foreground text-sm" data-testid="move-publishing">
      Visitors get pages from {serving}. Publishing goes on while the files copy; at the switch it waits a moment. You
      can leave this page.
    </p>
  );
}

/** A refused Stop, Resume or Cancel, in core's fixed words. */
export function ActionProblem({ action }: { action: MoveAction }) {
  if (action.state !== 'failed') return null;
  return (
    <p
      className="text-destructive basis-full text-sm"
      role="alert"
      data-testid="move-action-problem"
      data-code={action.code}
    >
      {action.message}
    </p>
  );
}

/** Shown instead of an action to someone who is not the installation's owner. */
export function OwnerOnly({ what }: { what: string }) {
  return (
    <p className="text-muted-foreground flex items-start gap-2 text-sm" data-testid="move-owner-only">
      <ICON.access className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      Only the owner of this Foliwake installation can {what}.
    </p>
  );
}
