// The move while it runs, inline on the Storage tab (no dialog: a move takes minutes and the owner may
// leave): where to, the time left once it can be measured, the register line From → To, the four steps as a
// live region, what publishing does meanwhile, and the one action, Stop the move.
import type { MoveView } from '../../../api/storage-move-types';
import { RouteLine } from './RouteLine';
import { ActionProblem, OwnerOnly, PublishingWhileRunning, RunSheet } from './RunSheet';
import { capitalized, inkedShare, placeName, stepLines, timeLeft, type CopySample } from './run-texts';
import { StepList } from './StepList';
import type { MoveAction } from './use-storage-move';

import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface MoveRunProps {
  site: string;
  move: MoveView;
  samples: readonly CopySample[];
  action: MoveAction;
  owner: boolean;
  onStop: () => void;
}

/** Why Stop is not offered now, or what it does. */
function stopHint(move: MoveView): string {
  if (move.state === 'stopping') return 'The move stops once the files in flight are written.';
  if (move.state === 'finishing') return 'The site is switched over; the last steps finish by themselves.';
  if (!move.can.stop) return 'The switch can’t be stopped; it takes a moment.';
  return 'Nothing changes for visitors. You can resume later.';
}

function StopFoot({ move, action, onStop }: Pick<MoveRunProps, 'move' | 'action' | 'onStop'>) {
  const stopping = move.state === 'stopping' || (action.state === 'busy' && action.what === 'stop');
  const offered = move.state === 'running' || move.state === 'stopping';
  return (
    <>
      {offered ? (
        <button
          type="button"
          className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
          disabled={stopping || !move.can.stop}
          aria-describedby="move-stop-hint"
          onClick={onStop}
          data-testid="move-stop"
        >
          {stopping ? <Spinner className="size-4" /> : null}
          {stopping ? 'Stopping…' : 'Stop the move'}
        </button>
      ) : null}
      <p className="text-muted-foreground min-w-0 flex-1 basis-60 text-sm" id="move-stop-hint">
        {stopHint(move)}
      </p>
      <ActionProblem action={action} />
    </>
  );
}

export function MoveRun({ site, move, samples, action, owner, onStop }: MoveRunProps) {
  const left = timeLeft(move, samples);
  const foot = owner ? <StopFoot move={move} action={action} onStop={onStop} /> : <OwnerOnly what="stop the move" />;
  return (
    <RunSheet move={move} foot={foot}>
      <p className="text-base leading-snug" data-testid="move-headline">
        <strong>
          Moving {site} to {placeName(move, 'to')}.
        </strong>
        {left ? <> {left}</> : null}
      </p>
      <RouteLine
        from={capitalized(placeName(move, 'from'))}
        to={capitalized(placeName(move, 'to'))}
        inked={inkedShare(move)}
        state="run"
      />
      <div role="status" aria-live="polite" id="move-run-status" tabIndex={-1} className="outline-none">
        <StepList steps={stepLines(site, move)} />
      </div>
      <PublishingWhileRunning site={site} move={move} />
    </RunSheet>
  );
}
