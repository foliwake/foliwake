// Explicit Sync / Preview / Publish
// from the dashboard. Each request starts a job in this admin process and
// returns at once (202); the dashboard polls `GET …/operations` for progress
// and results (no websockets, no timers on the server).
//
// - Sync: the foundation's `syncSource` (never changes refs), bounded by
//   FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS (default: the coordinator's 10 min),
//   cancellable (AbortSignal → SOURCE_CANCELLED) and coalesced per site +
//   source: a second request while one runs gets the running job.
// - Preview: optionally syncs the named sources first, as separate engine
//   operations; when any of those syncs is not accepted the preview is NOT
//   run (refs/preview.json and the selections stay as they were). Then the
//   same engine path as `foliwake preview` (src/operations/content-operation.ts
//   runContentOperation), which records the pinned snapshots with the preview.
// - Publish: only the selected pages, only with the reviewed version
//   (`expect`), enforced by the publisher (PUBLISH_PREVIEW_CHANGED /
//   PUBLISH_NOT_PREVIEWED / PUBLISH_PREVIEW_UNVERIFIED); a newer snapshot is
//   never substituted.
// Previews and publications of one site run one after another in this
// process; across processes the engine's state lease and the ref CAS apply.
// A preview's syncs run before it joins that queue (a long sync never blocks
// a publication). At most MAX_QUEUED_PER_SITE previews/publications wait or
// run per site (429 beyond); each has a deadline (FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS,
// default 15 min): one that has not started by then is dropped without
// running; one still running is reported as past its deadline and the queue
// moves on — it cannot be stopped safely, so its real outcome replaces that
// report when it arrives. Job messages never carry raw exception text:
// engine-coded refusals keep their message (filesystem paths removed), any
// other error becomes a generic message and the details go to the server log.
// Jobs live in memory (the last 50 per site); a restart forgets them, never
// the engine state.
// W3 (speed work package 2026-10-24): a publication reports its commit at once
// (`delivery.state = 'pending'` with the committed release) and keeps running
// for its own bounded cache refresh wait (unchanged: settle delay + 30 s);
// `complete` only after the final purge was acknowledged. The refresh rows are
// the publisher's durable ones: a closed browser does not stop them, and after
// an admin restart they stay recorded (src/admin/release.ts `live.delivery`)
// for `foliwake operation recover --wait`.
import { randomBytes } from 'node:crypto';

import { type ContentOperationOutcome, runContentOperation } from '../operations/content-operation.js';
import { committedFact, settledFact } from '../operations/delivery.js';
import { refreshPendingMessage } from '../operations/refresh-message.js';
import type { ExpectedVersion } from '../publish/db.js';
import type { PublishProgress } from '../publish/index.js';
import { withoutPaths } from '../shared/without-paths.js';
import type { Env } from '@foliwake/release-formats/brand';
import type { Digest } from '../shared/canonical.js';
import type { CredentialedSite, Site } from '../sites/config.js';
import type { SyncResult } from '../sources/coordinator.js';
import type { PluginRegistry } from '../sources/registry.js';
import { isWorkingFolder } from '../sources/snapshots.js';
import { phase, startPhase } from '../observability/timings.js';
import { ApiError } from './errors.js';
import { JobWaiters } from './job-waiters.js';
import { pluginState } from './sources.js';
import type { Job, JobKind, JobState, JobStep, ProgressStepId } from './jobs.js';
import { runSyncStep } from './sync-step.js';
import { contentProblems, describeError, jobText, resultMessage } from './job-messages.js';
import { type ComparedOutcome, previewResultChanges, runComparedPreview } from './preview-result.js';
import { adminLog, adminTimingsDir, observeJob } from '../observability/admin.js';

export type { Job, JobKind, JobState, JobStep, ProgressStep, ProgressStepId, PublishDelivery } from './jobs.js';
export { describeError } from './job-messages.js';

const MAX_JOBS_PER_SITE = 50;
/** Previews/publications of one site waiting or running in this process. */
export const MAX_QUEUED_PER_SITE = 5;
export const DEFAULT_OPERATION_TIMEOUT_MS = 15 * 60 * 1000;
const newJobId = (): string => `job_${randomBytes(8).toString('hex')}`;

export interface OperationsOptions {
  env: Env;
  syncTimeoutMs?: number;
  /** Deadline of a preview/publication job, queue wait included (default 15 min). */
  operationTimeoutMs?: number;
  /** Bound of a publication's wait for its own cache refresh (default: the site's settle delay + 30 s). */
  refreshTimeoutMs?: number;
  /** Re-reads the configuration: the source's configDigest now (a job accepted under an older configuration does not select). */
  currentConfigDigest: (siteId: string, sourceId: string) => Promise<Digest | null>;
  /** Test seam: replaces runContentOperation. */
  contentOperation?: typeof runContentOperation;
}

export class Operations {
  readonly #jobs = new Map<string, Job>();
  readonly #controllers = new Map<string, AbortController>();
  /** site\0source → running sync job id (coalescing). */
  readonly #syncs = new Map<string, string>();
  /** site → tail of its preview/publish chain. */
  readonly #chains = new Map<string, Promise<unknown>>();
  /** Preview/publish jobs whose operation reported its commit (progress `committed`). */
  readonly #committed = new Set<string>();
  /** Who waits for the jobs to end (drain()). */
  readonly #waiters = new JobWaiters();
  readonly #options: OperationsOptions;

  constructor(options: OperationsOptions) {
    this.#options = options;
  }

  list(siteId: string): Job[] {
    return [...this.#jobs.values()].filter((j) => j.site === siteId).reverse();
  }

  get(siteId: string, jobId: string): Job {
    const job = this.#jobs.get(jobId);
    if (!job || job.site !== siteId) throw new ApiError(404, 'OPERATION_UNKNOWN', `There is no operation "${jobId}" for site "${siteId}" in this admin process (operations are kept in memory until the process stops).`);
    return job;
  }

  /** Running sync of a source (for the source view). */
  runningSync(siteId: string, sourceId: string): Job | null {
    const id = this.#syncs.get(`${siteId}\0${sourceId}`);
    return id ? (this.#jobs.get(id) ?? null) : null;
  }

  cancel(siteId: string, jobId: string): Job {
    const job = this.get(siteId, jobId);
    if (job.state !== 'running') return job;
    if (!job.cancellable) throw new ApiError(409, 'OPERATION_NOT_CANCELLABLE', 'This step cannot be stopped safely: a preview or publication runs to its commit point (or fails before it). Only syncs can be cancelled.');
    this.#controllers.get(job.id)?.abort();
    return job;
  }

  // ------------------------------------------------------------- sync

  #checkSyncable(site: Site, sourceId: string, registry: PluginRegistry): void {
    const source = site.sources.find((s) => s.id === sourceId);
    if (!source) throw new ApiError(404, 'SOURCE_UNKNOWN', `Site "${site.id}" has no content source "${sourceId}".`);
    if (isWorkingFolder(source)) throw new ApiError(422, 'SOURCE_WORKING_FOLDER', `Source "${sourceId}" is a Markdown folder: preview and publish read it when they start; there is no snapshot to sync.`);
    if (!source.enabled) throw new ApiError(422, 'SOURCE_DISABLED', `Source "${sourceId}" is disabled; enable it before syncing.`);
    const plugin = pluginState(registry, source.plugin);
    if (plugin.state !== 'installed') throw new ApiError(422, 'SOURCE_PLUGIN_UNAVAILABLE', `Source "${sourceId}" cannot be synced: ${plugin.reason}`);
  }

  #newJob(site: string, kind: JobKind, fields: Partial<Job>): Job {
    const job: Job = {
      id: newJobId(),
      site,
      kind,
      sources: [],
      pages: null,
      state: 'running',
      stage: null,
      cancellable: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      code: null,
      message: 'Started.',
      problems: [],
      steps: [],
      progress: [],
      result: null,
      delivery: null,
      trace: null,
      ...fields,
    };
    this.#jobs.set(job.id, job);
    const ofSite = [...this.#jobs.values()].filter((j) => j.site === site && j.state !== 'running');
    for (const old of ofSite.slice(0, Math.max(0, ofSite.length - MAX_JOBS_PER_SITE))) this.#jobs.delete(old.id);
    return job;
  }

  // Author-facing preview steps (§3): each one is entered only when the operation reports it.
  #enter(job: Job, id: ProgressStepId): void {
    if (job.kind !== 'preview') return;
    const last = job.progress.at(-1);
    if (last?.id === id) return;
    if (last?.state === 'running') last.state = 'done';
    job.progress.push({ id, state: 'running' });
  }

  #endSteps(job: Job, ok: boolean): void {
    if (job.kind !== 'preview') return;
    const last = job.progress.at(-1);
    if (last?.state === 'running') last.state = ok ? 'done' : 'failed';
    if (ok && job.progress.length > 0) job.progress.push({ id: 'ready', state: 'done' });
  }

  #finish(job: Job, state: JobState, code: string | null, message: string): void {
    job.state = state;
    job.code = code;
    job.message = message;
    job.stage = null;
    job.cancellable = false;
    job.finishedAt = new Date().toISOString();
    this.#controllers.delete(job.id);
    this.#waiters.changed();
  }

  /**
   * Resolves when no preview or publication accepted here is running, from its admission on (one
   * still queued counts): a stopping admin process ends them first. The caller bounds the wait.
   */
  drain(): Promise<void> {
    return this.#waiters.until(() => ![...this.#jobs.values()].some((job) => job.kind !== 'sync' && job.state === 'running'));
  }

  // One sync step (shared by sync jobs and preview-with-sync jobs; sync-step.ts). Never throws.
  #syncStep(job: Job, site: Site, sourceId: string, registry: PluginRegistry, signal: AbortSignal, pages: string[] | null = null): Promise<{ ok: boolean; result: SyncResult | null; step: JobStep }> {
    return runSyncStep({ options: this.#options, enterFetching: (j) => this.#enter(j, 'fetching') }, job, site, sourceId, registry, signal, pages);
  }

  startSync(site: Site, sourceId: string, registry: PluginRegistry): { job: Job; coalesced: boolean } {
    this.#checkSyncable(site, sourceId, registry);
    const key = `${site.id}\0${sourceId}`;
    const running = this.#syncs.get(key);
    if (running) {
      const job = this.#jobs.get(running);
      if (job && job.state === 'running') return { job, coalesced: true };
    }
    const job = this.#newJob(site.id, 'sync', { sources: [sourceId], cancellable: true, message: `Syncing ${sourceId}…` });
    const controller = new AbortController();
    this.#controllers.set(job.id, controller);
    this.#syncs.set(key, job.id);
    void (async () => {
      const { ok, step } = await this.#syncStep(job, site, sourceId, registry, controller.signal);
      if (this.#syncs.get(key) === job.id) this.#syncs.delete(key);
      if (!ok) job.problems = step.problems ?? [];
      this.#finish(job, ok ? 'succeeded' : step.state === 'cancelled' ? 'cancelled' : 'failed', step.code, step.message);
    })();
    return { job, coalesced: false };
  }

  // ------------------------------------------------------------- preview / publish

  /** Previews/publications of a site waiting or running here (the queue bound counts these). */
  #queued(siteId: string): number {
    return [...this.#jobs.values()].filter((j) => j.site === siteId && j.kind !== 'sync' && j.state === 'running').length;
  }

  #admit(siteId: string): void {
    if (this.#queued(siteId) >= MAX_QUEUED_PER_SITE) {
      throw new ApiError(429, 'TOO_MANY_OPERATIONS', `${MAX_QUEUED_PER_SITE} previews or publications of this site are already waiting or running in this admin process. Wait for them to finish, then try again.`);
    }
  }

  // Previews and publications of one site in this process run one after
  // another, each within its deadline (queue wait included). A job that has
  // not started by its deadline is dropped without running; a running one is
  // reported as past its deadline and the queue moves on (it cannot be
  // stopped safely; its real outcome replaces the report when it arrives).
  // Resolves when `run` settled (or the job was dropped without running); used only by the opt-in timings.
  #chain(job: Job, run: () => Promise<void>): Promise<void> {
    let settled!: () => void;
    const done = new Promise<void>((resolve) => {
      settled = resolve;
    });
    const timeoutMs = this.#options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const minutes = `${Math.round(timeoutMs / 1000)} s`;
    const guardedRun = async (): Promise<void> => {
      if (job.state !== 'running') return settled();
      if (Date.now() >= deadline) {
        settled();
        job.steps.push({ kind: job.kind === 'publish' ? 'publish' : 'preview', state: 'skipped', code: 'OPERATION_DEADLINE', message: 'Not run: it waited longer than its deadline.' });
        this.#finish(job, 'failed', 'OPERATION_DEADLINE', `Not started within ${minutes}: other operations of this site took too long. Nothing was changed by this request; try again.`);
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (job.state === 'running') {
            job.code = 'OPERATION_DEADLINE';
            job.message = this.#committed.has(job.id)
              ? `Committed; still finishing after ${minutes} (this entry is updated when it ends). The change is in place; check Preview and Live.`
              : `Still running after ${minutes}. It cannot be stopped safely; it will commit or fail on its own (this entry is updated then). Check Preview and Live; \`foliwake operation recover\` resolves an unfinished operation.`;
          }
          resolve();
        }, Math.max(0, deadline - Date.now()));
        timer.unref?.();
      });
      try {
        await Promise.race([run().finally(settled), late]);
      } finally {
        clearTimeout(timer);
      }
    };
    const tail = this.#chains.get(job.site) ?? Promise.resolve();
    const next = tail.then(guardedRun, guardedRun);
    this.#chains.set(job.site, next);
    void next.finally(() => {
      if (this.#chains.get(job.site) === next) this.#chains.delete(job.site);
    });
    return done;
  }

  #progress(job: Job, site?: Site): (event: PublishProgress) => void {
    return (event) => {
      job.stage = event.stage;
      if (event.stage === 'validating') this.#enter(job, 'checking');
      else if (event.stage === 'preparing-images' || event.stage === 'uploading' || event.stage === 'committing') this.#enter(job, 'preparing');
      if (event.stage === 'committed') {
        this.#committed.add(job.id);
        // W3: live changed now; the job keeps running until its own final cache refresh (or the bounded wait) ends.
        if (job.kind === 'publish' && job.delivery === null) {
          // The publisher's own times (the final refresh is queued with exactly this due time); the receive time is
          // only a fallback for a publisher that does not report them.
          const now = Date.now();
          const committedAt = event.committedAt ?? now;
          const finalDueAt = event.finalDueAt ?? committedAt + (site?.settleDelayMs ?? 0);
          job.delivery = { state: 'pending', committedAt: new Date(committedAt).toISOString(), siteRelease: null, generation: null, finalAfter: new Date(finalDueAt).toISOString(), completedAt: null, reason: null };
          job.message = 'Published (committed); cache refresh pending. Visitors may briefly see the previous version.';
        }
      }
    };
  }

  // W3: the publisher's committed result, before the bounded refresh wait.
  #committedResult(job: Job, result: { state: string; siteRelease?: string; generation?: number; invalidation?: 'not_required' }): void {
    const delivery = job.delivery;
    if (!delivery) return;
    delivery.siteRelease = result.siteRelease ?? null;
    delivery.generation = result.generation ?? null;
    const fact = committedFact(result);
    if (fact === 'not_required') delivery.state = 'not_required';
    else if (fact === 'refresh_acknowledged') {
      delivery.state = 'complete';
      delivery.completedAt = new Date().toISOString();
    } else {
      job.message = `Published → release ${delivery.generation} (${delivery.siteRelease}); cache refresh pending. Visitors may briefly see the previous version.`;
    }
  }

  // A throw from an operation. If it already committed (review 2 P2-A), the
  // job is a success: live/preview changed, only the result could not be read.
  #thrown(job: Job, kind: 'preview' | 'publish', error: unknown, site: Site): void {
    const { code, message } = describeError(error, job, site, { committed: this.#committed.has(job.id) });
    if (this.#committed.delete(job.id)) {
      const what = kind === 'preview' ? 'Preview updated' : 'Published';
      const text = `${what} (committed${kind === 'publish' ? '; live changed' : ''}), but reading its result afterwards failed (${code}: ${message}). Check ${kind === 'publish' ? 'Live' : 'Preview'}; \`foliwake status\` shows the release.`;
      job.steps.push({ kind, state: 'succeeded', code, message: text });
      if (job.delivery?.state === 'pending') job.delivery.reason = `the result could not be read (${code}); the cache refresh stays recorded`;
      this.#endSteps(job, true);
      this.#finish(job, 'succeeded', null, text);
      return;
    }
    job.steps.push({ kind, state: 'failed', code, message });
    this.#endSteps(job, false);
    this.#finish(job, 'failed', code, `${code}: ${message}`);
  }

  #record(job: Job, kind: 'preview' | 'publish', outcome: ComparedOutcome, site: Site): void {
    this.#committed.delete(job.id);
    const { result, inputs, warnings } = outcome;
    const pendingRefresh = outcome.refresh?.state === 'pending'
      ? refreshPendingMessage(kind, { generation: result.generation ?? null, siteRelease: result.siteRelease ?? null, reason: withoutPaths(outcome.refresh.reason ?? 'not finished', site) })
      : null;
    const ok = result.state === 'committed' || result.state === 'done' || result.state === 'noop';
    const message = resultMessage(result, job, site);
    const synced = job.steps.filter((s) => s.kind === 'sync' && s.changes);
    job.result = { state: result.state, siteRelease: result.siteRelease ?? null, generation: result.generation ?? null, inputs, warnings, refresh: outcome.refresh?.state === 'done' || outcome.refresh?.state === 'pending' ? outcome.refresh.state : null, ...(kind === 'preview' ? { changes: previewResultChanges(outcome, synced.map((s) => s.changes!)) } : {}) };
    job.steps.push({ kind, state: ok ? 'succeeded' : 'failed', code: result.code ?? null, message, siteRelease: result.siteRelease ?? null });
    if (job.delivery) {
      job.delivery.siteRelease ??= result.siteRelease ?? null;
      job.delivery.generation ??= result.generation ?? null;
      const fact = settledFact(result, outcome.refresh);
      if (fact === 'refresh_acknowledged' && job.delivery.state === 'pending') {
        job.delivery.state = 'complete';
        job.delivery.completedAt = new Date().toISOString();
      } else if (outcome.refresh?.state === 'pending') {
        job.delivery.reason = jobText(outcome.refresh.reason ?? 'not finished', job, site);
      } else if (fact === 'not_required') job.delivery.state = 'not_required';
    }
    this.#endSteps(job, ok);
    if (!ok) {
      job.problems = contentProblems(result.diagnostics ?? [], site);
      this.#finish(job, 'failed', result.code ?? 'OPERATION_FAILED', message);
      return;
    }
    const what = kind === 'preview' ? 'Preview updated' : 'Published';
    this.#finish(
      job,
      'succeeded',
      null,
      result.state === 'noop'
        ? `Nothing to do: ${result.message ? message : 'already up to date.'}`
        : pendingRefresh
          ? `${pendingRefresh}${warnings.length ? ` ${warnings.join(' ')}` : ''}`
          : `${what} → release ${result.generation} (${result.siteRelease}).${kind === 'preview' ? ' Live is unchanged; review the preview, then publish the pages you checked.' : outcome.refresh?.state === 'done' ? ' Cache refresh complete.' : ''}${warnings.length ? ` ${warnings.join(' ')}` : ''}`,
    );
  }

  startPreview(site: Site, { pages, syncFirst, registry, scope = 'auto', syncPages = false }: { pages: string[] | null; syncFirst: string[]; registry: PluginRegistry; scope?: 'auto' | 'site'; syncPages?: boolean }): Job {
    for (const sourceId of syncFirst) this.#checkSyncable(site, sourceId, registry);
    for (const sourceId of syncFirst) {
      if (this.#syncs.has(`${site.id}\0${sourceId}`)) throw new ApiError(409, 'SYNC_RUNNING', `A sync of "${sourceId}" is already running; wait for it (or cancel it) and preview then.`);
    }
    this.#admit(site.id);
    const job = this.#newJob(site.id, 'preview', { sources: [...syncFirst], pages, cancellable: syncFirst.length > 0, message: syncFirst.length ? 'Syncing first…' : 'Waiting…' });
    const controller = new AbortController();
    this.#controllers.set(job.id, controller);
    const keys = syncFirst.map((s) => `${site.id}\0${s}`);
    for (const key of keys) this.#syncs.set(key, job.id);
    const failed = (error: unknown): void => {
      const { code, message } = describeError(error, job, site);
      job.steps.push({ kind: 'preview', state: 'failed', code, message });
      this.#endSteps(job, false);
      this.#finish(job, 'failed', code, `${code}: ${message}`);
    };
    const preview = async (previewPages: string[] | null): Promise<void> => {
      if (job.state !== 'running') return;
      try {
        job.cancellable = false;
        job.stage = 'preview';
        job.message = 'Previewing…';
        // The engine call reads (and then validates) the content first: "Checking pages".
        this.#enter(job, 'checking');
        job.pages = previewPages;
        const run = this.#options.contentOperation ?? runContentOperation;
        const outcome = await runComparedPreview(run, site as CredentialedSite, { kind: 'preview', pages: previewPages, requestedBy: 'admin', onProgress: this.#progress(job) });
        this.#record(job, 'preview', outcome, site);
      } catch (error) {
        this.#thrown(job, 'preview', error, site);
      }
    };
    // The job's context; opt-in timings (FOLIWAKE_ADMIN_TIMINGS_DIR): one report for the whole job (syncs, queue wait, preview).
    void observeJob({ dir: adminTimingsDir(this.#options.env), kind: 'preview', job, site }, async () => {
      // Step 1 (optional): syncs — separate engine operations that never touch
      // refs; they run before the job joins the site's preview/publish queue.
      let previewPages = pages;
      try {
        for (const sourceId of syncFirst) {
          const { ok, result, step } = await phase('sync', () => this.#syncStep(job, site, sourceId, registry, controller.signal, syncPages ? pages : null));
          if (!ok) {
            this.#endSteps(job, false);
            job.steps.push({ kind: 'preview', state: 'skipped', code: null, message: 'Not run: a sync before it was not accepted.' });
            job.problems = step.problems ?? [];
            this.#finish(job, step.state === 'cancelled' ? 'cancelled' : 'failed', step.code ?? 'SOURCE_SYNC_REJECTED', `${sourceId}: ${step.message} The preview was not updated.`);
            return;
          }
          // "Sync & preview" of a source without explicit pages: preview that source's pages (the others show live).
          // `scope: 'site'` ("Update preview"): every page, whatever was synced first.
          if (scope === 'auto' && pages === null && syncFirst.length === 1 && result) previewPages = result.items.map((i) => i.page_id).filter((id): id is string => typeof id === 'string');
        }
      } catch (error) {
        failed(error);
        return;
      } finally {
        for (const key of keys) if (this.#syncs.get(key) === job.id) this.#syncs.delete(key);
      }
      job.cancellable = false;
      if (previewPages !== null && previewPages.length === 0) {
        const last = job.progress.at(-1);
        if (last?.state === 'running') last.state = 'done';
        job.steps.push({ kind: 'preview', state: 'skipped', code: null, message: 'The source has no pages to preview.' });
        this.#finish(job, 'succeeded', null, 'Synced; the source has no pages, so the preview was not changed.');
        return;
      }
      job.message = 'Waiting for other operations of this site…';
      // Step 2: the preview — its own engine operation, in the site's queue.
      const endQueue = startPhase('queue.wait');
      await this.#chain(job, () => {
        endQueue();
        return preview(previewPages);
      });
    });
    return job;
  }

  startPublish(site: Site, { pages, expect, useSelected = [] }: { pages: string[]; expect: ExpectedVersion; useSelected?: string[] }): Job {
    this.#admit(site.id);
    const job = this.#newJob(site.id, 'publish', { pages, message: 'Waiting…' });
    const dir = adminTimingsDir(this.#options.env);
    const queued = Date.now();
    this.#chain(job, () => observeJob({ dir, kind: 'publish', job, site, queuedMs: Date.now() - queued }, async () => {
      try {
        job.stage = 'validating';
        job.message = 'Publishing…';
        const run = this.#options.contentOperation ?? runContentOperation;
        const outcome = await run(site as CredentialedSite, { kind: 'publish', pages, expect, useSelected, requestedBy: 'admin', onProgress: this.#progress(job, site), onCommitted: (result) => this.#committedResult(job, result), wait: true, ...(this.#options.refreshTimeoutMs ? { refreshTimeoutMs: this.#options.refreshTimeoutMs } : {}) });
        this.#record(job, 'publish', outcome, site);
      } catch (error) {
        this.#thrown(job, 'publish', error, site);
      }
    }));
    return job;
  }
}

// The request checks live in ./job-requests.ts; the dashboard's routes take them from here, with the jobs they start.
export { previewRequest, publishRequest } from './job-requests.js';
