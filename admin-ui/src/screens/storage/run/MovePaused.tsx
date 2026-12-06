// A move that waits for the owner: stopped (amber: a choice, never shown as a fault) or failed (crimson,
// with core's fixed text of the error). Both say where the site is served from and offer Resume, which goes
// on where the move was. Cancelling a move (it deletes the partial copy) comes with the next update.
import { Pause } from 'lucide-react';

import type { MoveView } from '../../../api/storage-move-types';
import { clock } from '../../../lib/time';
import { RouteLine } from './RouteLine';
import { ActionProblem, OwnerOnly, RunSheet } from './RunSheet';
import { capitalized, copiedLine, failedHeadline, inkedShare, placeName, resumeHint, stepLines } from './run-texts';
import { StepList } from './StepList';
import type { MoveAction } from './use-storage-move';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface MovePausedProps {
  site: string;
  move: MoveView;
  action: MoveAction;
  owner: boolean;
  onResume: () => void;
}

const at = (iso: string) => clock(new Date(iso));

function Stopped({ move }: { move: MoveView }) {
  return (
    <div className="bg-warning-surface flex items-start gap-2.5 rounded-md px-3.5 py-3 text-sm" role="status">
      <Pause className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p>
        <strong>The move was stopped at {at(move.updatedAt)}.</strong> {copiedLine(move)}
      </p>
    </div>
  );
}

/** Core's fixed text of the error, how often it was tried and when. */
function errorLine(move: MoveView): string {
  if (!move.error) return 'Its process is gone. Resume settles it and goes on where it was.';
  const when = at(move.error.at);
  const tries = move.error.attempts > 1 ? `Tried ${move.error.attempts} times, the last at ${when}.` : `At ${when}.`;
  return `${move.error.message} ${tries}`;
}

function Failed({ move }: { move: MoveView }) {
  return (
    <div className="bg-danger-surface flex items-start gap-2.5 rounded-md px-3.5 py-3 text-sm" role="alert">
      <ICON.danger className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="grid gap-1">
        <p>
          <strong>{failedHeadline(move)}</strong> {copiedLine(move)}
        </p>
        <p data-testid="move-error" data-code={move.error?.code ?? 'STALLED'}>
          {errorLine(move)}
        </p>
      </div>
    </div>
  );
}

function WhereNow({ site, move }: { site: string; move: MoveView }) {
  if (move.serving === 'to') {
    return (
      <p className="text-base leading-snug" data-testid="move-where-now">
        {site} already uses <strong>{placeName(move, 'to')}</strong>. Visitors get pages from there.
      </p>
    );
  }
  const reopened = move.pausePublishing ? ' Publishing is open again while the move waits.' : '';
  return (
    <p className="text-base leading-snug" data-testid="move-where-now">
      {site} still uses <strong>{placeName(move, 'from')}</strong>. Visitors are not affected.{reopened}
    </p>
  );
}

function ResumeFoot({ move, action, onResume }: Pick<MovePausedProps, 'move' | 'action' | 'onResume'>) {
  const busy = action.state === 'busy' && action.what === 'resume';
  return (
    <>
      <button
        type="button"
        className={cn(buttonVariants(), 'max-sm:h-11')}
        disabled={busy || !move.can.resume}
        aria-describedby="move-resume-hint"
        onClick={onResume}
        data-testid="move-resume"
      >
        {busy ? <Spinner className="size-4" /> : null}
        {busy ? 'Resuming…' : 'Resume the move'}
      </button>
      <p className="text-muted-foreground min-w-0 flex-1 basis-60 text-sm" id="move-resume-hint">
        {resumeHint(move)} Cancelling a move, which deletes the partial copy, comes in the next update.
      </p>
      <ActionProblem action={action} />
    </>
  );
}

export function MovePaused({ site, move, action, owner, onResume }: MovePausedProps) {
  const stopped = move.state === 'stopped';
  const foot = owner ? (
    <ResumeFoot move={move} action={action} onResume={onResume} />
  ) : (
    <OwnerOnly what="resume the move" />
  );
  return (
    <RunSheet move={move} foot={foot}>
      {stopped ? <Stopped move={move} /> : <Failed move={move} />}
      <WhereNow site={site} move={move} />
      <RouteLine
        from={capitalized(placeName(move, 'from'))}
        to={capitalized(placeName(move, 'to'))}
        inked={inkedShare(move)}
        state={stopped ? 'stopped' : 'failed'}
      />
      <div id="move-run-status" tabIndex={-1} className="outline-none">
        <StepList steps={stepLines(site, move)} />
      </div>
    </RunSheet>
  );
}
