// The preview update this page follows, as an OperationRow: its reported steps as chips, a deadline
// notice or the starting line first, the elapsed time.
import type { Job } from '../../api/types';
import { OperationRow, StepChip } from '../../components/operation-row';
import { Elapsed, startingLine, useElapsed } from '../../operations';
import { overdueLine } from '../../publication-state';
import { STEP_LABEL } from './step-labels';

/** `title`, `className`, `fetching`: as card 1 of the path strip shows it (default: the stand-alone row). */
export function PreviewProgress({
  job,
  jobs,
  title = 'Update preview',
  className = 'mb-4',
  fetching,
  live = true,
}: {
  job: Job;
  jobs: readonly Job[];
  title?: string;
  className?: string;
  fetching?: string;
  /** false: no live region (card 1 announces its count line only, not the elapsed time). */ live?: boolean;
}) {
  const steps = job.progress ?? [];
  const seconds = useElapsed(job.startedAt, job.finishedAt);
  // No step reported yet: queued behind another operation only when one is known to run (startingLine).
  const starting = job.state === 'running' ? startingLine(job, jobs, seconds) : null;
  const overdue = overdueLine(job);
  return (
    <OperationRow
      kind="preview"
      state={job.state}
      role={live ? 'status' : undefined}
      testId="preview-progress"
      className={className}
      title={title}
      elapsed={<Elapsed job={job} />}
      steps={
        <>
          {overdue ? (
            <li
              data-testid="overdue"
              data-state="overdue"
              data-committed={String(overdue.committed)}
              className="bg-warning-surface text-warning basis-full rounded-md px-2 py-1 text-xs font-medium"
            >
              {overdue.text}
            </li>
          ) : steps.length === 0 ? (
            <StepChip state="waiting" data-state="waiting" data-starting={starting?.state ?? 'not-started'}>
              {starting ? starting.text : 'Not started.'}
            </StepChip>
          ) : null}
          {steps.map((step) => (
            <StepChip key={step.id} state={step.state} data-step={step.id} data-state={step.state}>
              {step.id === 'fetching' && fetching ? fetching : STEP_LABEL[step.id]}
              {step.state === 'failed' ? ' — failed' : ''}
            </StepChip>
          ))}
        </>
      }
      summary={
        job.state === 'running' ? (
          <p className="text-muted-foreground text-xs">
            The current preview and live stay as they are until the new preview is ready.
          </p>
        ) : null
      }
    />
  );
}
