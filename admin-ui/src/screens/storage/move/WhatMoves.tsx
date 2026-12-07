// Step 2 of "Move storage…", What moves: core's plan in numbers, read only. Every release is copied, older
// versions included, so any version can still be made live; the list says what that is for this site.
// Operations that are not finished, a count that stopped at its limit and a refusal are said here too.
import type { MoveStoragePlan } from '../../../api/storage-move-types';
import { amountText, includedItems, placeName } from './plan-texts';
import type { PlanRead } from './use-move-plan';

import { Note } from '@/components/note';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface WhatMovesProps {
  site: string;
  read: PlanRead;
  onRetry: () => void;
}

function Loading() {
  return (
    <p className="text-muted-foreground flex items-center gap-2 text-sm" data-testid="move-plan-loading">
      <Spinner className="size-4" />
      Counting what moves…
    </p>
  );
}

function ReadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="grid justify-items-start gap-3 text-sm" role="alert" data-testid="move-plan-failed">
      <p>
        <strong>What moves could not be read.</strong> {message}
      </p>
      <button type="button" className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')} onClick={onRetry}>
        Read again
      </button>
    </div>
  );
}

function Remarks({ site, plan }: { site: string; plan: MoveStoragePlan }) {
  const waiting = plan.unfinishedOperations;
  return (
    <>
      {waiting > 0 ? (
        <Note title={`${waiting === 1 ? 'One operation' : `${waiting} operations`} of ${site} not finished yet.`}>
          The copy starts anyway; the switch waits for {waiting === 1 ? 'it' : 'them'}.
        </Note>
      ) : null}
      <PlanProblem plan={plan} />
    </>
  );
}

/** Why core would refuse this move now, in its fixed words (also on Confirm, where Move back opens). */
export function PlanProblem({ plan }: { plan: MoveStoragePlan }) {
  if (!plan.problem) return null;
  return (
    <div
      className="bg-danger-surface rounded-md px-3.5 py-3 text-sm"
      role="alert"
      data-testid="move-plan-problem"
      data-code={plan.problem.code}
    >
      <strong>This move can’t start now.</strong> {plan.problem.message}
    </div>
  );
}

function Plan({ site, plan }: { site: string; plan: MoveStoragePlan }) {
  const items = includedItems(plan.includes);
  return (
    <>
      <p>
        Every release of {site}, older versions included, {plan.ontoPrevious ? 'goes back' : 'is copied'} to{' '}
        {placeName(plan.to)}: <strong data-testid="move-plan-amount">{amountText(plan)}</strong>. Any version can still
        be made live after the move.
      </p>
      {plan.ontoPrevious ? (
        <p data-testid="move-plan-back">
          The old copy there already holds most of it: only what it lacks, anything published since the last move, is
          copied.
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="grid list-disc gap-1 pl-5" aria-label="What is copied" data-testid="move-plan-includes">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-muted-foreground">
        Each file is read back and checked before {site} switches over. Nothing is deleted from {placeName(plan.from)}.
      </p>
      <Remarks site={site} plan={plan} />
    </>
  );
}

export function WhatMoves({ site, read, onRetry }: WhatMovesProps) {
  return (
    <section className="grid gap-3 text-sm" aria-labelledby="move-what-title" data-testid="move-step-what">
      <h3 id="move-what-title" tabIndex={-1} className="text-base outline-none">
        What moves
      </h3>
      {read.state === 'ready' ? <Plan site={site} plan={read.plan} /> : null}
      {read.state === 'failed' ? <ReadFailed message={read.message} onRetry={onRetry} /> : null}
      {read.state === 'loading' || read.state === 'idle' ? <Loading /> : null}
    </section>
  );
}
