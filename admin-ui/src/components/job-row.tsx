// A dashboard job (sync / preview / publish, operations.tsx) as an OperationRow: the plain summary, the
// steps as chips, Cancel while it may be cancelled, the engine's messages (with release IDs) under Details.
import type { ReactNode } from 'react';

import type { Job } from '../api/types';
import { Elapsed, KIND, jobStatus, jobSummary, useElapsed } from '../operations';

import { isCommitUnknown } from '../publication-state';
import { RecoverAction } from '../recovery/RecoverAction';
import { commitOfJob } from '../recovery/target';

import { OperationRow, StepChip } from './operation-row';
import { ProblemList, problemSummary } from './problem-list';
import { TraceLink } from './trace-link';
import { Badge } from './ui/badge';

const STEP_STATE: Record<string, string> = {
  succeeded: 'done',
  running: 'running',
  failed: 'failed',
  skipped: 'waiting',
  cancelled: 'waiting',
};

/** A job whose commit got no answer: its summary, until it is known what came of it, and the way to finish it. */
function Unfinished({ job, children }: { job: Job; children: ReactNode }) {
  if (!isCommitUnknown(job)) return children;
  const target = commitOfJob(job);
  return (
    <RecoverAction siteId={job.site} target={target} title={children} onSettled={() => undefined} announces={false} />
  );
}

export function JobRow({
  job,
  jobs = [],
  onCancel,
  testId,
}: {
  job: Job;
  jobs?: readonly Job[];
  onCancel?: (job: Job) => void;
  testId?: string;
}) {
  const seconds = useElapsed(job.startedAt, job.finishedAt);
  const status = jobStatus(job);
  return (
    <OperationRow
      kind={job.kind}
      state={job.state}
      role="status"
      testId={testId}
      data-job={job.id}
      title={`${KIND[job.kind]}${job.sources.length ? ` ${job.sources.join(', ')}` : ''}`}
      status={<Badge variant={status.kind}>{status.label}</Badge>}
      elapsed={<Elapsed job={job} />}
      trace={<TraceLink trace={job.trace} />}
      steps={
        job.steps.length > 1
          ? job.steps.map((step, index) => (
              <StepChip key={`${step.kind}-${index}`} state={STEP_STATE[step.state] ?? 'waiting'}>
                {KIND[step.kind]}
                {step.source ? ` ${step.source}` : ''} {step.state}
              </StepChip>
            ))
          : undefined
      }
      summary={
        job.state !== 'running' && job.problems?.length ? (
          <div className="grid gap-2">
            <p data-testid="job-summary">
              {job.kind === 'sync'
                ? 'New changes not accepted'
                : job.kind === 'preview'
                  ? 'Preview not updated'
                  : 'Nothing published'}{' '}
              · published pages unchanged · {problemSummary(job.problems)}
            </p>
            <ProblemList problems={job.problems} testId="job-problems" />
          </div>
        ) : (
          <Unfinished job={job}>
            <p data-testid="job-summary">{jobSummary(job, jobs, seconds)}</p>
          </Unfinished>
        )
      }
      onCancel={job.state === 'running' && job.cancellable && onCancel ? () => onCancel(job) : undefined}
      details={
        <>
          {job.code ? <p>code {job.code}</p> : null}
          <p>{job.message}</p>
          {job.trace ? <p>trace {job.trace.id}</p> : null}
          {job.steps.length > 1
            ? job.steps.map((step, index) => (
                <p key={`${step.kind}-${index}`}>
                  {KIND[step.kind]}
                  {step.source ? ` ${step.source}` : ''} {step.state}: {step.message}
                </p>
              ))
            : null}
        </>
      }
    />
  );
}
