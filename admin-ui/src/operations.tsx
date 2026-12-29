// Dashboard operations (sync / preview / publish) run as jobs in the
// admin process. This hook lists a site's jobs and reports each job that
// finishes — to every open reader of the site, whichever screen started it.
// The list, its reads and its single poller per site live in operations-store.ts.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from './api/client';
import { provenRefreshComplete } from '../../src/operations/delivery';
import type { Job, LiveDelivery, PublishDelivery } from './api/types';
import { useApp } from './app-context';
import { addStartedJob, readJobs, siteJobs, subscribeJobs } from './operations-store';

export interface Operations {
  jobs: Job[];
  error: string | null;
  refresh: () => Promise<void>;
  /** Starts a job; returns it, or null when the request was refused (the error is kept and shown). */
  start: (run: () => Promise<{ job: Job }>) => Promise<Job | null>;
  cancel: (job: Job) => Promise<void>;
  /** The running job of a source (sync, or a preview that syncs it first). */
  runningFor: (sourceId: string) => Job | null;
}

export function useOperations(siteId: string, onFinished?: (job: Job) => void): Operations {
  const { api } = useApp();
  const [jobs, setJobs] = useState<Job[]>(() => siteJobs(siteId).jobs);
  const [readError, setReadError] = useState<string | null>(() => siteJobs(siteId).error);
  const [actionError, setActionError] = useState<string | null>(null);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  // Subscribe to the site's shared jobs (operations-store.ts), then read them once: a read already in
  // flight for another reader is joined, and the store polls once for all readers while a job runs.
  useEffect(() => {
    const entry = siteJobs(siteId);
    entry.read = () => api.operations(siteId).then((r) => r.operations);
    const view = () => {
      setJobs(entry.jobs);
      setReadError(entry.error);
    };
    const unsubscribe = subscribeJobs(entry, view, (job) => finished.current?.(job));
    view();
    void readJobs(entry);
    return unsubscribe;
  }, [api, siteId]);

  const refresh = useCallback(() => readJobs(siteJobs(siteId)), [siteId]);

  const start = useCallback(
    async (run: () => Promise<{ job: Job }>) => {
      setActionError(null);
      try {
        const { job } = await run();
        addStartedJob(siteJobs(siteId), job);
        return job;
      } catch (e) {
        setActionError(
          e instanceof ApiError
            ? `${e.message} (${e.code})`
            : e instanceof Error
              ? e.message
              : 'The operation could not be started.',
        );
        return null;
      }
    },
    [siteId],
  );

  const cancel = useCallback(
    async (job: Job) => {
      try {
        await api.cancelOperation(siteId, job.id);
      } catch (e) {
        setActionError(e instanceof ApiError ? `${e.message} (${e.code})` : 'The operation could not be cancelled.');
      }
      await refresh();
    },
    [api, siteId, refresh],
  );

  const runningFor = useCallback(
    (sourceId: string) => jobs.find((j) => j.state === 'running' && j.sources.includes(sourceId)) ?? null,
    [jobs],
  );

  return { jobs, error: actionError ?? readError, refresh, start, cancel, runningFor };
}

export const KIND: Record<Job['kind'], string> = { sync: 'Sync', preview: 'Preview', publish: 'Publish' };

/** The status of a job in words, and its tone. */
export function jobStatus(job: Job): { label: string; kind: 'good' | 'info' | 'neutral' | 'warning' } {
  // W3: a committed publication is never shown as merely "Running" or as failed while its cache update continues.
  if (job.kind === 'publish' && job.delivery?.settled)
    return { label: 'Published · cache update complete', kind: 'good' };
  if (job.kind === 'publish' && job.delivery?.state === 'pending')
    return { label: `Published · cache update ${job.state === 'running' ? 'pending' : 'not confirmed'}`, kind: 'good' };
  if (job.state === 'running') return { label: `Running${job.stage ? ` · ${job.stage}` : ''}`, kind: 'info' };
  if (job.state === 'succeeded') return { label: 'Done', kind: 'good' };
  if (job.state === 'cancelled') return { label: 'Cancelled', kind: 'neutral' };
  return { label: 'Failed', kind: 'warning' }; // the code is under Details
}

/** Human-readable reasons of the engine's refusals (the engine's own message stays under Details). */
export const REFUSAL: Record<string, string> = {
  PUBLISH_PREVIEW_CHANGED: 'The preview or its content changed after you reviewed it.',
  PUBLISH_NOT_PREVIEWED: 'A selected page is not part of the preview you reviewed.',
  PUBLISH_PREVIEW_UNVERIFIED:
    'The versions this preview was prepared from are not recorded, so the reviewed version cannot be proven.',
  PUBLISH_CODE_CHANGED: 'The site code changed after this preview was prepared.',
  SOURCE_SYNC_REJECTED:
    'The latest update of a source failed; its pages are only published from the previously accepted version when you say so.',
  // W5 (scoped Drupal updates): a selected page was kept from an earlier read, not read again; publishing it would not prove its current version.
  SOURCE_PAGE_NOT_REREAD:
    'A selected page was not read again from its source by the latest update, so the version you reviewed cannot be proven current. Update that page (or the whole source) first.',
};

/** Why a sync or preview failed, in plain words (`: …`), for the codes that have them; the code is under Details. */
function failureReason(job: Pick<Job, 'code' | 'message'>): string {
  if (job.code === 'OPERATION_DEADLINE') return ': other operations of this site took too long. Try again';
  if (job.code !== 'SOURCE_NOT_SYNCED') return '';
  const id = /source "([^"]+)"/.exec(job.message)?.[1];
  const source = id ? `source “${id}”` : 'a source';
  const what = 'Pause it on Sources to preview the others, or fix its update';
  return `: ${source} has never been fetched successfully. ${what}`;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

// Seconds matter here: the final refresh follows the commit by the settle delay (15 s by default).
export const clock = (iso: string | null | undefined): string => {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'an unknown time';
};

/** After this many seconds without a reported step, a running job that is not visibly queued says it is still starting. */
export const STILL_STARTING_S = 10;

/**
 * A running job that has reported no step yet. The admin runs the previews and publications of one
 * site one after another (src/admin/operations.ts `#chain`), but the job API has no explicit "queued"
 * stage: it waits for another operation only when an earlier preview/publication of this site is
 * still running in this admin (`jobs`). Otherwise it is starting; after STILL_STARTING_S it says
 * so honestly (an operation of the CLI or another admin process is not listed here).
 */
export function startingLine(
  job: Job,
  jobs: readonly Job[],
  seconds: number | null,
): { state: 'queued' | 'starting' | 'slow'; text: string } {
  const behind = jobs.some(
    (j) =>
      j.id !== job.id &&
      j.site === job.site &&
      j.state === 'running' &&
      (j.kind === 'preview' || j.kind === 'publish') &&
      j.startedAt <= job.startedAt,
  );
  if (behind) return { state: 'queued', text: 'Waiting for another operation of this site to finish…' };
  if (seconds !== null && seconds >= STILL_STARTING_S)
    return { state: 'slow', text: 'Still starting — another operation of this site may be running.' };
  return { state: 'starting', text: 'Starting…' };
}

/**
 * B-1 (refactoring plan R2): a preview or publication still running past its deadline
 * (`code === 'OPERATION_DEADLINE'` while running, src/admin/operations.ts `#chain`). Committed — the
 * publication's delivery is set, or the engine reported a stage after its commit: the change is in
 * place and still finishing. Not committed yet: it cannot be stopped safely, and `foliwake operation recover`
 * resolves an unfinished operation. Null for any other job (also one dropped before it started).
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
        text: `${what} is past its deadline but already committed: the change is in place and still finishing. This entry is updated when it ends.`,
      }
    : {
        committed,
        text: `${what} is past its deadline and still running. It cannot be stopped safely; it will commit or fail on its own. If it does not end, foliwake operation recover on the server resolves an unfinished operation.`,
      };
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
    ? `It finished after this operation ended (for example by foliwake operation recover); confirmed at ${clock(settled.at)}.`
    : `Live has since moved on to version ${settled.supersededBy} and no cache update is pending any more; confirmed at ${clock(settled.at)}.`;
}

/**
 * One line in plain words; release, snapshot and code IDs stay in the job's Details. `jobs`: the
 * site's jobs (whether a job that has not started is queued behind another); `seconds`: its elapsed time.
 */
export function jobSummary(job: Job, jobs: readonly Job[] = [], seconds: number | null = null): string {
  const sources = job.sources.join(', ');
  const pages = job.pages?.length ?? 0;
  if (job.state === 'running') {
    // A sync that reads (alone, or first in an «Update preview»): how far it is.
    const reading = job.steps.find((s) => s.kind === 'sync' && s.state === 'running' && s.progress);
    if (reading?.progress)
      return `Fetching ${reading.source ?? sources}: ${reading.progress.done} of ${reading.progress.total} files read…`;
    if (job.kind === 'sync') return `Fetching ${sources}…`;
    const overdue = overdueLine(job);
    if (overdue) return overdue.text;
    if (job.kind === 'preview')
      return job.stage === null && job.steps.length === 0
        ? startingLine(job, jobs, seconds).text
        : 'Preparing the preview…';
    if (job.delivery?.state === 'pending')
      return `${count(pages, 'page')} published — cache update pending. Visitors may briefly see the previous version.`;
    return `Publishing ${count(pages, 'page')}…`;
  }
  if (job.state === 'cancelled') return 'Cancelled; nothing was changed by this operation.';
  if (job.state === 'succeeded') {
    if (job.kind === 'sync') return `Fetched ${sources}. The preview and live are unchanged.`;
    if (job.kind === 'preview')
      return job.result === null
        ? 'Fetched; nothing to preview.'
        : job.result.state === 'noop'
          ? 'The preview was already up to date.'
          : 'Preview updated. Live is unchanged.';
    if (job.result?.state === 'noop') return 'Already published: live already has this version; nothing was changed.';
    if (job.delivery?.state === 'complete')
      return `${count(pages, 'page')} published. Cache update complete.${job.delivery.settled ? ` ${settledNote(job.delivery)}` : ''}`;
    return `${count(pages, 'page')} published.${job.result?.refresh === 'pending' || job.delivery?.state === 'pending' ? ' Cache update not confirmed yet; visitors may still see the previous version.' : ''}`;
  }
  const reason = job.code ? (REFUSAL[job.code] ?? null) : null;
  const why = failureReason(job);
  if (job.kind === 'sync') return `Fetching ${sources} failed${why}; the previously fetched version is kept.`;
  if (job.kind === 'preview') return `The preview update failed${why}; the previous preview is kept.`;
  const settled = job.delivery?.settled ? ` ${settledNote(job.delivery)}` : '';
  const committed = Boolean(job.delivery?.committedAt);
  if (committed && job.delivery?.state === 'complete') return `Published. Cache update complete.${settled}`;
  if (committed) return 'Published, but the cache update did not complete. The publication is not undone.';
  return `Not published.${reason ? ` ${reason} Live is unchanged.` : ''}`;
}

/**
 * Where a publication stands (W3 `job.delivery`, set by the server at the commit):
 * - `preparing`: running, not committed — live is unchanged;
 * - `committed`: live changed; the job still runs its own final cache refresh (pending);
 * - `delivered`: the final cache refresh was acknowledged, or no cache is configured;
 * - `unconfirmed`: live changed, but the job ended (bounded wait, deadline, unreadable
 *   result) without an acknowledged refresh — the rows stay recorded for
 *   `foliwake operation recover --wait`; never shown as delivered nor as "not published";
 * - `noop`: live already had this version; `failed` / `cancelled`: not published.
 * Older servers without `delivery` fall back to `result.refresh`.
 */
export type PublicationPhase =
  'preparing' | 'committed' | 'delivered' | 'unconfirmed' | 'noop' | 'failed' | 'cancelled';
export function publicationPhase(job: Job): PublicationPhase {
  const delivery = job.delivery ?? null;
  if (delivery?.state === 'complete' || delivery?.state === 'not_required') return 'delivered';
  if (delivery?.state === 'pending') return job.state === 'running' ? 'committed' : 'unconfirmed';
  if (job.state === 'running') return 'preparing';
  if (job.state === 'cancelled') return 'cancelled';
  if (job.state === 'failed') return 'failed';
  if (job.result?.state === 'noop') return 'noop';
  return job.result?.refresh === 'pending' ? 'unconfirmed' : 'delivered';
}

/** Seconds since `from` (to `to`, or now while running); re-renders once a second while running. */
export function useElapsed(from: string | null | undefined, to: string | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  const running = Boolean(from) && !to;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!from) return null;
  const start = new Date(from).getTime();
  const end = to ? new Date(to).getTime() : now;
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, Math.round((end - start) / 1000));
}

export function formatElapsed(seconds: number | null): string {
  if (seconds === null) return '';
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

export function Elapsed({ job }: { job: Job }) {
  const seconds = useElapsed(job.startedAt, job.finishedAt);
  if (seconds === null) return null;
  return (
    <span data-testid="elapsed">
      {job.state === 'running' ? `${formatElapsed(seconds)} so far` : `took ${formatElapsed(seconds)}`}
    </span>
  );
}
