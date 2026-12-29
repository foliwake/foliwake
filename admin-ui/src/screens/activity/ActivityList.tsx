// The one Activity list (activity-rows.ts): days, then a row per operation with its time, what happened and
// one thing at the end (the version it made, Running, or Failed with Show). A failure opens in place as a
// crimson block: what, where, the fix, and the code, steps and trace under Details.
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import { RecoverAction } from '../../recovery/RecoverAction';
import { keyOf } from '../../recovery/target';
import { useShownRecovery } from '../../recovery/use-recovery';
import { siteHash } from '../../routes';
import { timeOf } from '../history/version-text';
import type { ActivityDay, ActivityRow } from './activity-rows';

import { StepChip } from '@/components/operation-row';
import { Spinner } from '@/components/spinner';
import { TraceLink } from '@/components/trace-link';
import { linkClass, monoClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const STEP_CHIP: Record<string, string> = { succeeded: 'done', running: 'running', failed: 'failed' };
const STEP_WORD: Record<string, string> = {
  pending: 'waiting',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  skipped: 'skipped',
  cancelled: 'cancelled',
};

function Steps({ row }: { row: ActivityRow }) {
  if (row.steps.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-wrap gap-1.5">
      {row.steps.map((step) => (
        <StepChip
          key={step.name}
          state={STEP_CHIP[step.state] ?? 'waiting'}
          data-step={step.name}
          data-state={step.state}
        >
          {step.name}
          <span className="sr-only">: {STEP_WORD[step.state] ?? step.state}</span>
        </StepChip>
      ))}
    </ul>
  );
}

function What({ row }: { row: ActivityRow }) {
  return (
    <div className="min-w-0">
      <p className="wrap-anywhere">
        <strong className={cn('font-semibold', row.code && 'text-process')}>{row.title}</strong>
        {row.detail ? <span className="text-muted-foreground"> · {row.detail}</span> : null}
      </p>
      {row.stage ? (
        <p className="text-muted-foreground text-[0.8125rem]" data-testid="operation-stage">
          {row.stage}
        </p>
      ) : null}
      {row.state === 'running' ? <Steps row={row} /> : null}
    </div>
  );
}

function Failed({ row }: { row: ActivityRow }) {
  return (
    <>
      <span
        className={cn(
          'inline-flex items-center gap-1 text-[0.8125rem] font-semibold',
          row.fixedAt ? 'text-muted-foreground' : 'text-destructive',
        )}
      >
        <TriangleAlert className="size-4" aria-hidden="true" />
        Failed
      </span>
      {row.fixedAt ? (
        <span className="text-success text-[0.8125rem] font-semibold" data-testid="activity-fixed">
          ✓ Fixed {timeOf(row.fixedAt)}
        </span>
      ) : null}
    </>
  );
}

const STATE_WORDS: Partial<Record<ActivityRow['state'], string>> = {
  cancelled: 'Cancelled',
  unknown: 'Outcome unknown',
  stopped: 'Seems to have stopped',
  unanswered: 'No answer',
};

function End({ siteId, row, open, toggle, onCancel }: EndProps) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 max-md:col-start-2 max-md:justify-start">
      {row.state === 'running' ? (
        <span className="text-primary inline-flex items-center gap-1.5 text-[0.8125rem] font-semibold">
          <Spinner /> Running
        </span>
      ) : null}
      {row.cancellable && onCancel ? (
        <button type="button" className={textButtonClass} onClick={onCancel}>
          Cancel
        </button>
      ) : null}
      {row.version ? (
        <a
          className={cn(linkClass, 'text-[0.8125rem] underline')}
          href={siteHash(siteId, 'history', row.version.release)}
        >
          Version {row.version.generation}
        </a>
      ) : null}
      {row.state === 'failed' ? <Failed row={row} /> : null}
      {STATE_WORDS[row.state] ? (
        <span className="text-muted-foreground text-[0.8125rem]">{STATE_WORDS[row.state]}</span>
      ) : null}
      {row.failure || row.trace ? (
        <button
          type="button"
          className={cn(textButtonClass, 'text-[0.8125rem] underline')}
          aria-expanded={open}
          onClick={toggle}
        >
          {open ? 'Hide' : 'Show'}
        </button>
      ) : null}
    </div>
  );
}

interface EndProps {
  siteId: string;
  row: ActivityRow;
  open: boolean;
  toggle: () => void;
  onCancel?: () => void;
}

function Problem({ row }: { row: ActivityRow }) {
  const failure = row.failure;
  return (
    <div
      className={cn(
        'col-start-2 col-end-4 mt-2.5 grid max-w-[46rem] gap-x-3 gap-y-1 rounded-md border px-4 py-3',
        'grid-cols-[3.25rem_minmax(0,1fr)] max-md:col-start-1 max-md:grid-cols-1',
        failure ? 'bg-danger-surface border-destructive/30' : 'bg-muted/50',
      )}
      data-testid="activity-problem"
    >
      {failure ? (
        <dl className="contents [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground [&_dt]:text-[0.8125rem]">
          <dt>What</dt>
          <dd>{failure.what}</dd>
          {failure.where ? (
            <>
              <dt>Where</dt>
              <dd>{failure.where}</dd>
            </>
          ) : null}
          <dt>Fix</dt>
          <dd>{failure.fix}</dd>
        </dl>
      ) : null}
      <details className="col-span-full text-xs" data-testid="job-details" open={!failure}>
        <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">Details</summary>
        <div className="mt-1 grid gap-1">
          {failure?.code ? <p className={monoClass}>{failure.code}</p> : null}
          {row.state !== 'running' ? <Steps row={row} /> : null}
          <p className={monoClass}>{row.id}</p>
          {row.trace ? <p className={monoClass}>trace {row.trace.id}</p> : null}
          <TraceLink trace={row.trace} />
        </div>
      </details>
    </div>
  );
}

/** «Finish it» under a row that seems to have stopped, and its result once it is finished. */
function Unfinished({ siteId, row, onSettled }: { siteId: string; row: ActivityRow; onSettled: () => void }) {
  const shown = useShownRecovery(siteId);
  if (!row.recovery || (!row.unfinished && shown !== keyOf(row.recovery))) return null;
  return (
    <RecoverAction
      siteId={siteId}
      target={row.recovery}
      needed={row.unfinished}
      onSettled={onSettled}
      className="col-start-2 col-end-4 mt-1.5 mb-2 max-w-[46rem] max-md:col-end-3"
    />
  );
}

interface RowProps {
  siteId: string;
  row: ActivityRow;
  onCancel?: (row: ActivityRow) => void;
  /** Reads the list again, after a recovery settled a row. */
  onSettled: () => void;
}

function Row({ siteId, row, onCancel, onSettled }: RowProps) {
  const [open, setOpen] = useState(false);
  const ids = row.source === 'job' ? { 'data-job': row.id } : { 'data-operation': row.id };
  return (
    <li
      className={cn(
        'grid min-h-12 grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-4 px-5 py-1.5 not-first:border-t',
        'max-md:grid-cols-[3rem_minmax(0,1fr)] max-md:px-4 max-md:py-2',
        open && 'items-start py-3',
      )}
      data-state={row.state === 'done' ? 'succeeded' : row.state}
      data-kind={row.kind}
      {...ids}
    >
      <time className="text-muted-foreground text-[0.8125rem]" dateTime={row.at}>
        {timeOf(row.at)}
      </time>
      <What row={row} />
      <End
        siteId={siteId}
        row={row}
        open={open}
        toggle={() => setOpen(!open)}
        onCancel={onCancel ? () => onCancel(row) : undefined}
      />
      <Unfinished siteId={siteId} row={row} onSettled={onSettled} />
      {open ? <Problem row={row} /> : null}
    </li>
  );
}

export function ActivityList({ siteId, days, onCancel, onSettled }: Omit<RowProps, 'row'> & { days: ActivityDay[] }) {
  return (
    <div className="bg-card rounded-xl border pt-1 pb-2" data-testid="activity-list">
      {days.map((day) => (
        <section key={day.label} aria-label={day.label}>
          <h2 className="text-muted-foreground px-5 pt-3.5 pb-1.5 text-xs font-semibold max-md:px-4">{day.label}</h2>
          <ul>
            {day.rows.map((row) => (
              <Row key={row.key} siteId={siteId} row={row} onCancel={onCancel} onSettled={onSettled} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
