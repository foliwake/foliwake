// The move's register line, From ── To: a register mark at each place, joined by a dotted rule that is inked
// as the move goes (dark ink while it runs, amber when stopped, a dashed crimson rule when it failed).
// Decorative for assistive technology: the step list and the sentences above it say the same in words.
import type { CSSProperties } from 'react';

import { RegisterMark } from '@/components/proof-marks';
import { cn } from '@/lib/utils';

export type RouteState = 'run' | 'stopped' | 'failed' | 'done';

const INK: Record<RouteState, string> = {
  run: 'bg-foreground',
  stopped: 'bg-warning',
  failed: 'bg-destructive',
  done: 'bg-success',
};

interface RouteLineProps {
  from: string;
  to: string;
  /** How much of the line is inked, 0 to 1. */
  inked: number;
  state: RouteState;
}

function Station({ side, name }: { side: 'From' | 'To'; name: string }) {
  return (
    <p className={cn('grid min-w-0 gap-0.5 text-sm', side === 'To' && 'justify-items-end text-right')}>
      <span className="text-muted-foreground text-xs font-semibold">{side}</span>
      <strong className="font-semibold wrap-anywhere">{name}</strong>
    </p>
  );
}

export function RouteLine({ from, to, inked, state }: RouteLineProps) {
  const width = { width: `${Math.round(Math.max(0, Math.min(1, inked)) * 1000) / 10}%` } satisfies CSSProperties;
  return (
    <div className="grid gap-2 border-y py-4" data-testid="move-route" data-state={state}>
      <div className="grid grid-cols-[1.75rem_minmax(0,1fr)_1.75rem] items-center" aria-hidden="true">
        <RegisterMark className="text-foreground" />
        <span
          className={cn(
            'relative mx-1 h-0 border-t-[2px] border-dotted',
            state === 'failed' ? 'border-destructive border-t-[3px] border-dashed' : 'border-muted-foreground/50',
          )}
        >
          <span
            className={cn('absolute -top-[3px] left-0 h-1 rounded-[1px] motion-safe:transition-[width]', INK[state])}
            style={width}
            data-testid="move-route-ink"
          />
        </span>
        <RegisterMark className={state === 'failed' ? 'text-destructive' : 'text-muted-foreground'} />
      </div>
      <div className="flex justify-between gap-4">
        <Station side="From" name={from} />
        <Station side="To" name={to} />
      </div>
    </div>
  );
}
