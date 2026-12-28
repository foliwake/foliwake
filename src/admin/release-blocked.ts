// The reasons a publication would be refused now (§5 of the release view, moved out of release.ts):
// only those the server can prove, each with its evidence and what resolves it.
import { type PreviewBlockCode, previewBlocks } from '../operations/publication-blocked.js';
import type { SourceInputs } from '../operations/source-inputs.js';
import type { Job } from './operations.js';

/** A reason a publication would be refused now, with the evidence the server has (§5). */
export interface BlockedReason {
  code: 'NO_PREVIEW' | 'PREVIEW_RUNNING' | 'PUBLISH_RUNNING' | PreviewBlockCode;
  message: string;
  /** What resolves it. */
  action: string;
  evidence: Record<string, string | null>;
}

/** What the reasons are decided from: the running jobs, the two channels' code and the source snapshots. */
export interface BlockedInput {
  jobs: readonly Job[];
  preview: { release: string; code: string | null } | null;
  live: { code: string | null } | null;
  /** The snapshots the preview was built from (null: not recorded here). */
  inputs: SourceInputs | null;
  /** The snapshots selected now. */
  selections: SourceInputs;
  codeCurrent: boolean;
  pendingCode: string | null;
}

function runningReasons(jobs: readonly Job[]): BlockedReason[] {
  const running = jobs.filter((j) => j.state === 'running');
  const reasons: BlockedReason[] = [];
  const previewJob = running.find((j) => j.kind === 'preview');
  if (previewJob) {
    const action = 'Wait until it is ready, review it, then select the pages.';
    reasons.push({
      code: 'PREVIEW_RUNNING',
      message: 'A preview is being prepared.',
      action,
      evidence: { job: previewJob.id },
    });
  }
  const publishJob = running.find((j) => j.kind === 'publish');
  if (publishJob) reasons.push(publishRunning(publishJob));
  return reasons;
}

// W3: a committed publication still runs until its own final cache refresh; the next one waits for it.
function publishRunning(job: Job): BlockedReason {
  const evidence = { job: job.id };
  if (job.delivery?.state !== 'pending') {
    return {
      code: 'PUBLISH_RUNNING',
      message: 'A publication is in progress.',
      action: 'Wait until it finishes.',
      evidence,
    };
  }
  return {
    code: 'PUBLISH_RUNNING',
    message: 'The previous publication is live; its cache refresh is still running.',
    action: 'Wait until the cache refresh is complete (about the settle delay after the commit).',
    evidence,
  };
}

/** Every reason a publication of the current preview would be refused now. */
export function blockedReasons(input: BlockedInput): BlockedReason[] {
  const reasons = runningReasons(input.jobs);
  if (!input.preview) {
    reasons.push({
      code: 'NO_PREVIEW',
      message: 'There is no preview yet.',
      action: 'Update the preview, then review it.',
      evidence: {},
    });
    return reasons;
  }
  return [...reasons, ...previewBlocks({ ...input, preview: input.preview })];
}
