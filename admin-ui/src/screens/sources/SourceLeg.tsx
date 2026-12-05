// The first leg of the strip for one source (source-leg.ts): the source's mark, a line inked by state, the
// preview's mark, then the status word and its time. And the band of what needs the reader, under the row.
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Attention, Leg, LegState } from './source-leg';

import { ICON } from '@/components/icons';
import { RegisterMark } from '@/components/proof-marks';
import { cn } from '@/lib/utils';

const LINE: Record<LegState, string> = {
  done: 'border-t-[2px] border-success',
  held: 'border-t-[3px] border-dotted border-warning',
  failed: 'border-t-[3px] border-dashed border-destructive',
  running: 'border-t-[3px] border-dashed border-primary',
  paused: 'border-t-[2px] border-dotted border-input',
  none: 'border-t-[2px] border-dotted border-input',
};

const TITLE: Record<LegState, string> = {
  done: 'text-success',
  held: 'text-warning',
  failed: 'text-destructive',
  running: 'text-primary',
  paused: 'text-muted-foreground',
  none: 'text-muted-foreground',
};

export function SourceLegView({ leg, className }: { leg: Leg; className?: string }) {
  return (
    <div className={cn('grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-3', className)} data-leg={leg.state}>
      <span className="flex h-5 items-center" aria-hidden="true">
        <RegisterMark className="relative z-1 size-[18px]" />
        <span className={cn('-mx-[3px] h-0 flex-1', LINE[leg.state])} />
        <RegisterMark
          className={cn('relative z-1 size-[18px]', leg.state === 'done' ? 'text-success' : 'text-input')}
        />
      </span>
      <p className="text-[0.8125rem] leading-[1.3]" data-testid="source-leg">
        <strong className={cn('block font-semibold', TITLE[leg.state])}>{leg.title}</strong>
        {leg.note ? <span className="text-muted-foreground">{leg.note}</span> : null}
      </p>
    </div>
  );
}

/** The band of what needs the reader: amber when held up, crimson when failed; its one action at the end. */
export function AttentionBand({
  attention,
  action,
  className,
}: {
  attention: Attention;
  action: ReactNode;
  className?: string;
}) {
  const held = attention.tone === 'held';
  return (
    <div
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1 border-t px-5 py-3.5',
        'max-md:grid-cols-[auto_minmax(0,1fr)] max-md:px-4',
        held ? 'bg-warning-surface border-warning/35' : 'bg-danger-surface border-destructive/35',
        className,
      )}
      role={held ? 'status' : 'alert'}
      data-testid="source-attention"
      data-tone={attention.tone}
    >
      <TriangleAlert
        className={cn('size-5 self-start', held ? 'text-warning' : 'text-destructive')}
        aria-hidden="true"
      />
      <p className="max-w-[62ch]">{attention.text}</p>
      {action ? <div className="max-md:col-start-2 max-md:mt-1.5">{action}</div> : null}
    </div>
  );
}

export const OpenFileIcon = ICON.external;
