// One row per operation: kind icon · title · who · elapsed · stage ·
// step chips · result · Cancel · Details. Every screen that lists operations (Overview, Pages, Sources,
// Activity, Frontend) shows them with it.
import type { HTMLAttributes, ReactNode } from 'react';

import { KIND_ICON, STEP_ICON, type Tone } from './icons';
import { Spinner } from './spinner';
import { StatusIcon } from './status-icon';

import { cn } from '@/lib/utils';

import { Button } from '@/components/ui/button';

export type OperationKind = 'sync' | 'preview' | 'publish' | 'release' | 'rollback' | 'deploy' | 'branch' | 'other';
export type OperationState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** An operation's state as the tone of its cluster (a cancelled one has no overlay, as before). */
const STATE_TONE: Record<OperationState, Tone> = { running: 'running', succeeded: 'ok', failed: 'failed', cancelled: 'quiet' };

export interface OperationRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  kind: OperationKind;
  state: OperationState;
  title: ReactNode;
  /** The status badge (state, stage, cache update …). */
  status?: ReactNode;
  /** Who started it, when known. */
  who?: ReactNode;
  elapsed?: ReactNode;
  /** Its trace (a TraceLink), when one was recorded. */
  trace?: ReactNode;
  /** Lines shown before the steps (a deadline notice, the result of a run …). */
  lead?: ReactNode;
  /** Step chips: `<li>` elements (the caller keeps their test attributes). */
  steps?: ReactNode;
  /** The result or summary line. */
  summary?: ReactNode;
  onCancel?: (() => void) | undefined;
  /** The engine's own messages, under a closed Details disclosure. */
  details?: ReactNode;
  testId?: string;
}

export function OperationRow({
  kind,
  state,
  title,
  status,
  who,
  elapsed,
  trace,
  lead,
  steps,
  summary,
  onCancel,
  details,
  testId,
  className,
  ...rest
}: OperationRowProps) {
  return (
    <div data-testid={testId} data-state={state} className={cn('flex gap-3 rounded-lg border bg-card p-3 text-sm', className)} {...rest}>
      <StatusIcon kind={KIND_ICON[kind]} tone={STATE_TONE[state]} overlay={state !== 'cancelled'} className="mt-0.5" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <strong className="font-semibold">{title}</strong>
          {status}
          {who ? <span className="text-muted-foreground text-xs">{who}</span> : null}
          {elapsed ? <span className="text-muted-foreground text-xs tabular-nums">{elapsed}</span> : null}
          {trace}
          {onCancel ? (
            <Button type="button" variant="outline" size="sm" className="ml-auto h-7" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
        </div>
        {lead}
        {steps ? <ol className="flex flex-wrap gap-1.5">{steps}</ol> : null}
        {summary}
        {details ? (
          <details className="group text-xs" data-testid="job-details">
            <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer select-none">Details</summary>
            <div className="bg-muted mt-1.5 space-y-1 rounded-md p-2 font-mono break-words whitespace-pre-wrap">{details}</div>
          </details>
        ) : null}
      </div>
    </div>
  );
}

const CHIP_TONE: Record<string, string> = {
  done: 'bg-info-surface text-success',
  succeeded: 'bg-info-surface text-success',
  failed: 'bg-danger-surface text-destructive',
  running: 'bg-accent text-accent-foreground',
};

/** A step's state as a 12 px icon (decorative: the text next to it says the state). */
export function StepIcon({ state }: { state: string }) {
  if (state === 'running') return <Spinner className="size-3" />;
  const Icon = STEP_ICON[state] ?? STEP_ICON.waiting;
  return Icon ? <Icon className="size-3 shrink-0" aria-hidden="true" /> : null;
}

/** A step chip: done, running, failed or waiting (data-state is the caller's). */
export function StepChip({ state, children, className, ...rest }: HTMLAttributes<HTMLLIElement> & { state: string }) {
  const tone = CHIP_TONE[state] ?? 'bg-muted text-muted-foreground';
  return (
    <li className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', tone, className)} {...rest}>
      <StepIcon state={state} />
      {children}
    </li>
  );
}
