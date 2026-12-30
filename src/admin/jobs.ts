// The dashboard's jobs as ./operations.ts keeps them and `GET /api/sites/<id>/operations` lists them:
// a sync, preview or publication of this admin process, its steps, its author-facing progress and,
// for a publication, its delivery.
import type { TraceLink } from '../observability/trace-link.js';
import type { Problem } from '../shared/problems.js';
import type { PreviewChanges } from './preview-changes.js';
import type { SyncStepProgress } from './sync-step.js';

export type JobKind = 'sync' | 'preview' | 'publish';
export type JobState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** One step of a job (a preview job: its syncs, then the preview). */
export interface JobStep {
  kind: 'sync' | 'preview' | 'publish';
  source?: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  code: string | null;
  message: string;
  /** sync: the source's selection after the step; preview/publish: the committed site release. */
  snapshot?: string | null;
  revision?: string | null;
  siteRelease?: string | null;
  progress?: SyncStepProgress;
  /** sync: every problem of the attempt for authors (src/shared/problems.ts); absent when none. */
  problems?: Problem[];
  /** sync (accepted): the pages it changed, added, removed and deferred (preview-changes.ts). */
  changes?: PreviewChanges;
}

/**
 * A step of a preview as the author sees it.
 * Only steps the operation actually reported are listed — a sync step of the
 * job (`fetching`), the engine's progress events (`validating` → `checking`;
 * `preparing-images` / `uploading` / `committing` → `preparing`) and the
 * job's end (`ready`). Nothing is advanced by a timer.
 */
export type ProgressStepId = 'fetching' | 'checking' | 'preparing' | 'ready';
export interface ProgressStep {
  id: ProgressStepId;
  state: 'running' | 'done' | 'failed';
}

/**
 * W3: what visitors get from a publication's commit, apart from the job's own run. Reported
 * from the operation's progress (`committed`) and its result; nothing here advances on a timer.
 * - `pending`: live changed (committed), the final cache refresh is not acknowledged yet —
 *   visitors may briefly see the previous version. Never a failure and never rolled back.
 * - `complete`: the final cache refresh (the delayed second purge) was acknowledged.
 * - `not_required`: the commit was made with no cache configured; nothing to refresh.
 */
export interface PublishDelivery {
  state: 'pending' | 'complete' | 'not_required';
  /** When this admin process saw the commit (progress `committed`). */
  committedAt: string;
  /** The committed live release (null until the publisher returned its result, normally milliseconds later). */
  siteRelease: string | null;
  generation: number | null;
  /** When the final cache refresh is due at the earliest (commit + the site's settle delay). */
  finalAfter: string;
  /** When the final refresh was seen acknowledged. */
  completedAt: string | null;
  /** Why it is still pending after the bounded wait (purge failure, busy state database…); null while waiting. */
  reason: string | null;
}

export interface Job {
  id: string;
  site: string;
  kind: JobKind;
  /** sync: the source; preview with syncs: the synced sources. */
  sources: string[];
  /** Pages requested (null: every valid page). */
  pages: string[] | null;
  state: JobState;
  /** Engine stage while running (validating, uploading, committing…). */
  stage: string | null;
  cancellable: boolean;
  startedAt: string;
  finishedAt: string | null;
  code: string | null;
  message: string;
  /**
   * What stopped the job, for authors: every problem of the sync that was not accepted, or the content
   * problems of the pages a preview or publication refused. [] when none is known (`message` says why).
   */
  problems: Problem[];
  steps: JobStep[];
  /** Preview jobs: the author-facing steps reported so far (empty for other jobs). */
  progress: ProgressStep[];
  /** preview/publish: the operation result (site release, inputs). */
  result: {
    /** The engine's own operation (`sites.status` lists it). */
    operationId: string;
    state: string;
    siteRelease: string | null;
    generation: number | null;
    inputs: Record<string, unknown> | null;
    warnings: string[];
    /** Publications: their own cache refresh after the bounded wait. */
    refresh?: 'done' | 'pending' | null;
    /** Previews: what their syncs took in, by page ID (design 2026-11-13 §8.2); null when it ran no sync. */
    changes?: PreviewChanges | null;
  } | null;
  /** Publications (W3): set at the commit; null before it (and for previews and syncs). */
  delivery: PublishDelivery | null;
  /**
   * Previews and publications: their trace while traces are exported, null otherwise; its address is
   * built on each read from the current template (src/observability/admin.ts).
   */
  trace: TraceLink | null;
}
