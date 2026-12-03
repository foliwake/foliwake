// Observability of dashboard jobs: their context, their opt-in timings and the
// admin server's log category.
//
// Every preview/publish job runs in withContext({ job, site }) with the site's
// private values, so what the admin logs inside it carries the job and site
// and never the site's bucket, storage address, keys or folders.
//
// Opt-in phase timings (speed work package W0): with FOLIWAKE_ADMIN_TIMINGS_DIR
// set (read per job, so an operator can switch it on and off without a
// restart), every job of this admin process writes one `foliwake-timings/1`
// report (./timings.ts) to `<dir>/<ms>-admin-<kind>-<jobId>.json`: its syncs,
// the wait in the site's queue, the content operation (content.open,
// publisher.open, the publisher's own phases, cache.settle) — the same phase
// names as the CLI and the integration worker. Reports are per job
// (AsyncLocalStorage), so overlapping jobs never mix; they hold phase/counter
// names, numbers and the job/site IDs and engine revision only (no path, URL,
// key, credential or content). cpuMs is the whole process's CPU time during
// the job (other jobs running at the same time are included). A report that
// cannot be written is a server-log warning; the job's state, messages and
// result never depend on it.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { engineRevision } from '../shared/revision.js';
import type { Site } from '../sites/config.js';
import { sitePrivateValues } from '../sites/private-values.js';
import { withContext } from './context.js';
import { log } from './logging.js';
import type { PrivateValues } from './scope.js';
import { type TimingReport, withTimings } from './timings.js';
import { type TraceLink, recordActiveTrace, traceLink } from './trace-link.js';
import { traceEntry } from './traces.js';

/** The admin server's log (category ['foliwake', 'admin']). */
export const adminLog = log('admin');

/** The timings directory of the current environment, or null (timings off). */
export function adminTimingsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = env.FOLIWAKE_ADMIN_TIMINGS_DIR;
  return typeof dir === 'string' && dir !== '' ? dir : null;
}

/**
 * The values the job's logs must not show. A configured site always has them; should reading
 * them fail, the job still runs (observability never changes its outcome) but fails safe: its
 * logs withhold every value (./scope.ts), and a warning says so.
 */
function privateValuesOf(site: Site, jobId: string): PrivateValues {
  try {
    return sitePrivateValues(site, null);
  } catch {
    adminLog.warn`[admin] warning: the settings of site ${site.id} could not be read for log scrubbing; the logs of job ${jobId} withhold every value`;
    return 'unreadable';
  }
}

const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');

/** The dashboard jobs running in this process (observeJob()), each until it ends. */
const runningJobs = new Set<Promise<unknown>>();

/**
 * Resolves when every dashboard job running in this process has ended (and with it its trace), so
 * a stopping admin process flushes complete traces. The caller bounds the wait (src/cli/signal-stop.ts).
 */
export async function drainJobs(): Promise<void> {
  while (runningJobs.size > 0) await Promise.allSettled([...runningJobs]);
}

/** The job observeJob() runs: its ID, and its trace (null until one is recorded; then resolved on each read). */
export interface ObservedJob {
  id: string;
  trace: TraceLink | null;
}

/**
 * Runs `fn` (one job's work) in the job's context, with a timing recorder when
 * timings are on (`dir`), as the root `foliwake.admin.<kind>` of its trace when
 * traces are exported; then `job.trace` reads that trace (./trace-link.ts). Never
 * changes `fn`'s outcome. The job counts as running (drainJobs()) until it ends.
 */
export function observeJob<T>(
  { dir, kind, job, site, queuedMs }: { dir: string | null; kind: string; job: ObservedJob; site: Site; queuedMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const jobId = job.id;
  const inContext = (): Promise<T> => {
    recordActiveTrace((traceId) => {
      // Only the ID is kept: the address is built each time the job is read (listed, sent), from the
      // template of that moment, as for the operations table.
      Object.defineProperty(job, 'trace', { get: () => traceLink(traceId), enumerable: true, configurable: true });
    });
    return withContext({ job: jobId, site: site.id }, fn, privateValuesOf(site, jobId));
  };
  const work = dir ? traceEntry(`admin.${kind}`, () => timedJob(dir, { kind, jobId, queuedMs }, inContext)) : traceEntry(`admin.${kind}`, inContext);
  runningJobs.add(work);
  // Only the bookkeeping: the caller gets `work` itself, its value or its error.
  const forget = (): void => {
    runningJobs.delete(work);
  };
  work.then(forget, forget);
  return work;
}

/** `run` with one timing report written to `dir` (FOLIWAKE_ADMIN_TIMINGS_DIR). */
function timedJob<T>(dir: string, { kind, jobId, queuedMs }: { kind: string; jobId: string; queuedMs: number | undefined }, run: () => Promise<T>): Promise<T> {
  const file = path.join(dir, `${Date.now()}-admin-${safeId(kind)}-${safeId(jobId)}.json`);
  return withTimings(
    `admin.${kind}`,
    run,
    (report: TimingReport) => writeFile(file, `${JSON.stringify(report, null, 2)}\n`),
    () => adminLog.warn`[admin] warning: the timing report of job ${safeId(jobId)} could not be written; the job is unaffected`,
    { labels: { engine: engineRevision() }, ...(queuedMs !== undefined ? { queuedMs } : {}) },
  );
}
