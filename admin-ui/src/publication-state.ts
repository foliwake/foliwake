// Where a preview or a publication stands, read from its job and the durable state of live: past its
// deadline, committed, delivered, not known. Pure (no React).
import { provenRefreshComplete } from '../../src/operations/delivery';
import type { Job, LiveDelivery, PreviewAttempt, PublishDelivery } from './api/types';

// Seconds matter here: the final refresh follows the commit by the settle delay (15 s by default).
export const clock = (iso: string | null | undefined): string => {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'an unknown time';
};

/**
 * A preview or publication still running past its deadline (`code === 'OPERATION_DEADLINE'` while running,
 * src/admin/operations.ts `#chain`). Committed — the publication's delivery is set, or the engine reported a
 * stage after its commit: the change is in place and still finishing. Not committed yet: it cannot be stopped
 * safely, and nothing in the dashboard can finish it, because this very server still holds the site for it.
 * Null for any other job (also one dropped before it started).
 */
export function overdueLine(job: Job): { committed: boolean; text: string } | null {
  if (
    job.state !== 'running' ||
    job.code !== 'OPERATION_DEADLINE' ||
    (job.kind !== 'preview' && job.kind !== 'publish')
  )
    return null;
  const committed =
    Boolean(job.delivery) || job.stage === 'committed' || job.stage === 'purging' || job.stage === 'done';
  const what = job.kind === 'publish' ? 'This publication' : 'This preview update';
  return committed
    ? {
        committed,
        text:
          `${what} is past its deadline but already committed: the change is in place and still finishing. ` +
          'This entry is updated when it ends.',
      }
    : {
        committed,
        text:
          `${what} is past its deadline and still running. It cannot be stopped safely; it will commit or fail on ` +
          'its own. If it does not end, it cannot be finished from here, because this server still works on it: ' +
          'whoever runs the server restarts it, then runs foliwake operation recover --wait there.',
      };
}

/** The job ended without knowing whether its commit arrived: the storage did not answer (`commit_unknown`). */
export const isCommitUnknown = (job: Pick<Job, 'state' | 'result'>): boolean =>
  job.state === 'failed' && job.result?.state === 'commit_unknown';

/**
 * The last preview update, when it is this server's and ended without an answer. A newer one that the site recorded
 * (the command line, another server) is the last one then, whatever became of it.
 */
export function unknownPreview(jobs: readonly Job[], attempt: PreviewAttempt | null): Job | null {
  const newest = jobs.find((job) => job.kind === 'preview');
  if (!newest || !isCommitUnknown(newest)) return null;
  const isOlder = attempt?.origin === 'recorded' && attempt.at > (newest.finishedAt ?? newest.startedAt);
  return isOlder ? null : newest;
}

/** What a job says whose commit is not known. */
export function commitUnknownText(kind: Job['kind']): string {
  const what = kind === 'publish' ? 'live changed' : 'the preview changed';
  return `Not known yet whether ${what}.`;
}

/** The live part of the release view that can settle a finished publication's pending refresh. */
export interface LiveForSettle {
  release: string;
  generation: number;
  delivery?: LiveDelivery | null;
}

/**
 * A finished publication whose own refresh was still pending when its job ended, reconciled with the
 * durable delivery state of live (release view, read at `readAt`): when that state shows the same
 * commit (release and generation) with its cache refresh complete — or live moved on to a newer
 * release and no refresh of any operation is pending any more — the job is shown as complete
 * (`delivery.settled`). Only ever upgrades a pending job from a durable complete state; a pending
 * or unknown durable state leaves the job as it is, and a running job finishes its own refresh.
 * The evidence rule is the engine's (src/operations/delivery.ts provenRefreshComplete).
 */
export function settleDelivery(job: Job, live: LiveForSettle | null | undefined, readAt: string | null): Job {
  const delivery = job.delivery ?? null;
  const durable = live?.delivery ?? null;
  if (
    job.kind !== 'publish' ||
    job.state === 'running' ||
    !delivery ||
    delivery.state !== 'pending' ||
    !live ||
    !durable ||
    !readAt
  )
    return job;
  const proof = provenRefreshComplete(delivery, {
    release: live.release,
    generation: live.generation,
    delivery: durable,
  });
  return proof
    ? {
        ...job,
        delivery: { ...delivery, state: 'complete', settled: { at: readAt, supersededBy: proof.supersededBy } },
      }
    : job;
}

/** How a refresh confirmed after its job ended was observed (plain words; no instruction). */
export function settledNote(delivery: PublishDelivery | null | undefined): string {
  const settled = delivery?.settled;
  if (!settled) return '';
  return settled.supersededBy === null
    ? `It finished after this operation ended; confirmed at ${clock(settled.at)}.`
    : `Live has since moved on to version ${settled.supersededBy} and no cache update is pending any more; ` +
        `confirmed at ${clock(settled.at)}.`;
}

/**
 * Where a publication stands (W3 `job.delivery`, set by the server at the commit):
 * - `preparing`: running, not committed — live is unchanged;
 * - `committed`: live changed; the job still runs its own final cache refresh (pending);
 * - `delivered`: the final cache refresh was acknowledged, or no cache is configured;
 * - `unconfirmed`: live changed, but the job ended (bounded wait, deadline, unreadable
 *   result) without an acknowledged refresh — the rows stay recorded for recovery
 *   (recovery/); never shown as delivered nor as "not published";
 * - `unknown`: the commit was sent and its answer never came — live changed or did not; recovery finds out;
 * - `noop`: live already had this version; `failed` / `cancelled`: not published.
 * Older servers without `delivery` fall back to `result.refresh`.
 */
export type PublicationPhase =
  'unknown' | 'preparing' | 'committed' | 'delivered' | 'unconfirmed' | 'noop' | 'failed' | 'cancelled';
export function publicationPhase(job: Job): PublicationPhase {
  const delivery = job.delivery ?? null;
  if (delivery?.state === 'complete' || delivery?.state === 'not_required') return 'delivered';
  if (delivery?.state === 'pending') return job.state === 'running' ? 'committed' : 'unconfirmed';
  if (job.state === 'running') return 'preparing';
  if (job.state === 'cancelled') return 'cancelled';
  if (isCommitUnknown(job)) return 'unknown';
  if (job.state === 'failed') return 'failed';
  if (job.result?.state === 'noop') return 'noop';
  return job.result?.refresh === 'pending' ? 'unconfirmed' : 'delivered';
}
