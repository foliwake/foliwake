// The three steps of "Move storage…" under the drawer's title. On a phone only the current step keeps
// its label; the others stay as numbered marks.
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';

export const MOVE_STEPS = ['Where to', 'What moves', 'Confirm'] as const;

export function Stepper({ current }: { current: number }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" aria-label="Steps" data-testid="move-steps">
      {MOVE_STEPS.map((label, index) => {
        const n = index + 1;
        const done = n < current;
        const now = n === current;
        return (
          <li
            key={label}
            className={cn('flex items-center gap-1.5', now ? 'text-foreground font-semibold' : 'text-muted-foreground')}
            aria-current={now ? 'step' : undefined}
          >
            <span
              className={cn(
                'grid size-5 place-items-center rounded-full border text-[0.75rem]',
                now && 'border-primary text-primary',
                done && 'border-success text-success',
              )}
              aria-hidden="true"
            >
              {done ? <Check className="size-3" /> : n}
            </span>
            <span className={cn(!now && 'max-sm:sr-only')}>
              {label}
              {done ? <span className="sr-only"> (done)</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
