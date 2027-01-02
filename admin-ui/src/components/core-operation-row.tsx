// A core operation (core-operations.ts) as an OperationRow: its kind, state, stage ("rebuild: 120 of
// 900 pages"), "step x of n" and steps as chips, the error when it failed, the time it started, its trace.
import type { CoreOperation } from '../api/core';
import { stepPosition } from '../core-operations';
import { isActive, isStopped } from '../operation-state';
import { RecoverAction } from '../recovery/RecoverAction';

import { OperationRow, StepChip, type OperationKind, type OperationState } from '@/components/operation-row';
import { TraceLink } from '@/components/trace-link';
import { Badge } from '@/components/ui/badge';
import { formatTime } from '@/lib/format';

const KIND: Record<string, { label: string; icon: OperationKind }> = {
  sync: { label: 'Sync', icon: 'sync' },
  unpublish: { label: 'Unpublish', icon: 'publish' },
  withdraw: { label: 'Withdrawn versions', icon: 'publish' },
  unpreview: { label: 'Remove from preview', icon: 'preview' },
  rollback: { label: 'Roll back', icon: 'rollback' },
  create: { label: 'Create the site', icon: 'other' },
  preview: { label: 'Preview', icon: 'preview' },
  publish: { label: 'Publish', icon: 'publish' },
  'code.prepare': { label: 'Prepare code', icon: 'deploy' },
  'code.release': { label: 'Release code', icon: 'release' },
  'code.rollback': { label: 'Roll back code', icon: 'rollback' },
  'code.deploy': { label: 'Deploy code', icon: 'deploy' },
  'branches.update': { label: 'Update a branch preview', icon: 'branch' },
  'branches.remove': { label: 'Remove a branch preview', icon: 'branch' },
  'branches.bootstrap': { label: 'Prepare branch previews', icon: 'branch' },
  'site.reset-storage': { label: 'Reset storage', icon: 'other' },
};

const STATE: Record<
  CoreOperation['state'],
  { row: OperationState; label: string; badge: 'info' | 'good' | 'warning' | 'neutral' }
> = {
  queued: { row: 'running', label: 'Queued', badge: 'info' },
  running: { row: 'running', label: 'Running', badge: 'info' },
  succeeded: { row: 'succeeded', label: 'Done', badge: 'good' },
  failed: { row: 'failed', label: 'Failed', badge: 'warning' },
  cancelled: { row: 'cancelled', label: 'Cancelled', badge: 'neutral' },
  unknown: { row: 'cancelled', label: 'Outcome unknown', badge: 'warning' },
};

/** Its claim ran out, whatever the row said last. */
const STOPPED = { row: 'cancelled', label: 'Seems to have stopped', badge: 'warning' } as const;

type CoreStep = NonNullable<CoreOperation['steps']>[number];

const STEP_STATE: Record<string, string> = { succeeded: 'done', running: 'running', failed: 'failed' };

/** A step's state in words, for screen readers (the chip's colour shows it to the eye). */
const STEP_LABEL: Record<CoreStep['state'], string> = {
  pending: 'waiting',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  skipped: 'skipped',
  cancelled: 'cancelled',
};

/** One recorded operation of core as an OperationRow (Activity's «All recorded operations»). */
export function CoreOperationRow({
  operation,
  testId,
  onSettled,
}: {
  operation: CoreOperation;
  testId?: string;
  /** Reads the operation again, after a recovery settled it. */
  onSettled: () => void;
}) {
  const kind = KIND[operation.kind] ?? { label: operation.kind, icon: 'other' as const };
  const state = operation.abandoned ? STOPPED : STATE[operation.state];
  const position = stepPosition(operation);
  const active = isActive(operation);
  return (
    <OperationRow
      kind={kind.icon}
      state={state.row}
      title={kind.label}
      testId={testId}
      data-operation={operation.id}
      data-kind={operation.kind}
      status={
        <Badge variant={state.badge}>
          {state.label}
          {active && position ? ` · step ${position.current} of ${position.total}` : ''}
        </Badge>
      }
      elapsed={`started ${formatTime(operation.startedAt)}${operation.finishedAt ? ` · ended ${formatTime(operation.finishedAt)}` : ''}`}
      lead={
        active && operation.stage ? (
          <p className="text-sm" data-testid="operation-stage">
            {operation.stage}
          </p>
        ) : null
      }
      steps={
        operation.steps && operation.steps.length > 0
          ? operation.steps.map((step) => (
              <StepChip
                key={step.name}
                state={STEP_STATE[step.state] ?? 'waiting'}
                data-step={step.name}
                data-state={step.state}
              >
                {step.name}
                <span className="sr-only">: {STEP_LABEL[step.state]}</span>
              </StepChip>
            ))
          : undefined
      }
      summary={
        <>
          {operation.error ? <p className="text-destructive text-sm">{operation.error.message}</p> : null}
          <RecoverAction
            siteId={operation.site}
            target={{ kind: 'operation', id: operation.id }}
            needed={isStopped(operation)}
            onSettled={onSettled}
          />
        </>
      }
      trace={<TraceLink trace={operation.trace} />}
      details={
        <>
          <p>{operation.id}</p>
          {operation.trace ? <p>trace {operation.trace.id}</p> : null}
        </>
      }
    />
  );
}
