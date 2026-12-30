// The steps of a long change (a storage move, the removal of a source), each with a plain line beside it, and where the
// change is: done, now, stopped, failed or next. Each step says its state in words for a screen reader.
import { Check, Pause, X } from 'lucide-react';

import type { StepLine, StepState } from './run-texts';

import { Spinner } from '@/components/spinner';
import { cn } from '@/lib/utils';

const WORD: Record<StepState, string> = { done: 'Done', run: 'Now', paused: 'Stopped', failed: 'Failed', todo: 'Next' };

function Mark({ state }: { state: StepState }) {
  if (state === 'done') return <Check className="text-success size-4" aria-hidden="true" />;
  if (state === 'run') return <Spinner className="size-4" />;
  if (state === 'paused') return <Pause className="text-warning size-4" aria-hidden="true" />;
  if (state === 'failed') return <X className="text-destructive size-4" aria-hidden="true" />;
  return <span className="border-muted-foreground mx-1 size-2 rounded-full border-[1.5px]" aria-hidden="true" />;
}

export function StepList({ steps, testId = 'move-steps-run' }: { steps: StepLine[]; testId?: string }) {
  return (
    <ol className="grid text-sm" data-testid={testId}>
      {steps.map((step) => (
        <li
          key={step.id}
          className={cn(
            'grid min-h-10 grid-cols-[1.25rem_minmax(0,1fr)] items-center gap-x-3 border-b py-1.5 last:border-b-0',
            'sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]',
            step.state === 'todo' && 'text-muted-foreground',
          )}
          data-step={step.id}
          data-state={step.state}
        >
          <span className="grid place-items-center">
            <Mark state={step.state} />
          </span>
          <span
            className={cn(
              (step.state === 'run' || step.state === 'paused') && 'font-semibold',
              step.state === 'failed' && 'text-destructive font-semibold',
            )}
          >
            {step.name}
            <span className="sr-only">: {WORD[step.state]}</span>
          </span>
          <span
            className={cn(
              'text-muted-foreground col-start-2 text-sm sm:col-start-3 sm:text-right',
              step.state === 'run' && 'text-foreground font-semibold',
            )}
          >
            {step.sub}
          </span>
        </li>
      ))}
    </ol>
  );
}
