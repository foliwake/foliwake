// The strip's signature: a printer's register mark at each station, joined by a line whose colour and stroke
// say the state (done: thin green; waiting: thick vermilion; held up: dotted amber; failed: dashed crimson;
// nothing yet: dotted grey), with a short label. Across the top of a wide strip, down the left of a narrow one.
// Decorative for assistive technology: each station says its state in words.
import type { Segment, SegmentState } from './strip-state';

import { cn } from '@/lib/utils';

const INK: Record<SegmentState, string> = {
  done: 'border-primary border-solid @xl:border-t-[2px] @max-xl:border-l-2',
  running: 'border-primary border-solid @xl:border-t-[2px] @max-xl:border-l-2 animate-pulse',
  waiting: 'border-mark border-solid @xl:border-t-[4px] @max-xl:border-l-4',
  held: 'border-warning border-dotted @xl:border-t-[3px] @max-xl:border-l-[3px]',
  failed: 'border-destructive border-dashed @xl:border-t-[3px] @max-xl:border-l-[3px]',
  none: 'border-muted-foreground/50 border-dotted @xl:border-t-[2px] @max-xl:border-l-2',
};

const LABEL_INK: Record<SegmentState, string> = {
  done: 'text-primary',
  running: 'text-primary',
  waiting: 'text-mark',
  held: 'text-warning',
  failed: 'text-destructive',
  none: 'text-muted-foreground',
};

/** The register mark: a circle on cross hairs; quiet (grey) where nothing has arrived yet. */
export function RegisterMark({ quiet = false, done = false }: { quiet?: boolean; done?: boolean }) {
  return (
    <svg
      viewBox="0 0 28 28"
      className={cn('size-7 shrink-0', quiet ? 'text-muted-foreground/60' : done ? 'text-primary' : 'text-foreground')}
      aria-hidden="true"
    >
      <circle
        cx="14"
        cy="14"
        r="7"
        fill={done ? 'currentColor' : 'none'}
        fillOpacity={done ? 0.15 : 0}
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path d="M14 2v24 M2 14h24" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** A station's mark and the segment to the next station (none after the last). */
export function RegisterHead({ segment, quiet, done }: { segment: Segment | null; quiet?: boolean; done?: boolean }) {
  return (
    <div
      className="relative flex items-center gap-1 @xl:-mr-10 @max-xl:flex-col @max-xl:self-stretch"
      aria-hidden="true"
    >
      <RegisterMark quiet={quiet ?? false} done={done ?? false} />
      {segment ? (
        <>
          <span
            className={cn('flex-1 @xl:h-0 @max-xl:min-h-6 @max-xl:w-0', INK[segment.state])}
            data-segment={segment.state}
          />
          {segment.label ? (
            <span
              className={cn('absolute right-12 -top-3 text-xs font-semibold @max-xl:hidden', LABEL_INK[segment.state])}
            >
              {segment.label}
            </span>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The segment's label in the station's text of a narrow strip (the line runs down the left there). */
export function SegmentLabel({ segment }: { segment: Segment | null }) {
  if (!segment?.label) return null;
  return <p className={cn('text-xs font-semibold @xl:hidden', LABEL_INK[segment.state])}>{segment.label}</p>;
}
