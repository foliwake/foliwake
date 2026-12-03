// The jobs of a site, shared by every mounted reader (the screens and the header's "Running" strip):
// one list, one read at a time, and one poller per site — `…/operations` once a second only while a
// job runs and someone is reading. Each reader subscribes for re-renders and for the jobs that end.
import type { Job } from './api/types';

export const POLL_MS = 1000;

export interface SiteJobs {
  jobs: Job[];
  /** The last read failed (cleared by the next successful read). */
  error: string | null;
  /** Jobs seen running and not yet seen ending. */
  running: Set<string>;
  /** Mounted readers: re-render on change. */
  views: Set<() => void>;
  /** Mounted readers: told about each job that ends. */
  finished: Set<(job: Job) => void>;
  /** How the jobs are read (set by the mounted readers; the same request for all of them). */
  read: (() => Promise<Job[]>) | null;
  /** The read in flight: a second reader waits for it instead of sending its own. */
  inflight: Promise<void> | null;
  /**
   * Bumped when the last reader leaves: a read started before that is dropped when it answers, so a
   * reader that comes back later starts a fresh read instead of joining (or accepting) an old one.
   */
  epoch: number;
  timer: number | undefined;
}

const followed = new Map<string, SiteJobs>();

export function siteJobs(siteId: string): SiteJobs {
  let entry = followed.get(siteId);
  if (!entry) {
    entry = {
      jobs: [],
      error: null,
      running: new Set(),
      views: new Set(),
      finished: new Set(),
      read: null,
      inflight: null,
      epoch: 0,
      timer: undefined,
    };
    followed.set(siteId, entry);
  }
  return entry;
}

function notify(entry: SiteJobs) {
  for (const view of entry.views) view();
}

/** Polls while a job runs and at least one reader is mounted; stops otherwise. */
function syncPolling(entry: SiteJobs) {
  const wanted = entry.views.size > 0 && entry.jobs.some((j) => j.state === 'running');
  if (wanted && entry.timer === undefined) {
    entry.timer = window.setInterval(() => void readJobs(entry), POLL_MS);
  } else if (!wanted && entry.timer !== undefined) {
    window.clearInterval(entry.timer);
    entry.timer = undefined;
  }
}

/** A new list of the site's jobs: readers re-render, and each job seen ending is reported once. */
export function acceptJobs(entry: SiteJobs, list: Job[]) {
  const ended: Job[] = [];
  for (const job of list) {
    if (job.state === 'running') entry.running.add(job.id);
    else if (entry.running.delete(job.id)) ended.push(job);
  }
  entry.jobs = list;
  notify(entry);
  for (const job of ended) for (const report of entry.finished) report(job);
  syncPolling(entry);
}

/** Reads the jobs once (joining a read already in flight). A failure is kept in `error`. */
export function readJobs(entry: SiteJobs): Promise<void> {
  if (entry.inflight) return entry.inflight;
  const read = entry.read;
  if (!read) return Promise.resolve();
  const epoch = entry.epoch;
  const current = (): boolean => entry.epoch === epoch;
  const pending: Promise<void> = read()
    .then(
      (list) => {
        if (!current()) return;
        entry.error = null;
        acceptJobs(entry, list);
      },
      (error: unknown) => {
        if (!current()) return;
        entry.error = error instanceof Error ? error.message : 'Operations could not be read.';
        notify(entry);
      },
    )
    .finally(() => {
      if (entry.inflight === pending) entry.inflight = null;
    });
  entry.inflight = pending;
  return pending;
}

/** A job this tab started: listed at once (and polled) before the next read. */
export function addStartedJob(entry: SiteJobs, job: Job) {
  entry.running.add(job.id);
  entry.jobs = [job, ...entry.jobs.filter((j) => j.id !== job.id)];
  notify(entry);
  syncPolling(entry);
}

/** Registers a reader; the returned function unregisters it (and stops polling with the last one). */
export function subscribeJobs(entry: SiteJobs, view: () => void, finished: (job: Job) => void): () => void {
  entry.views.add(view);
  entry.finished.add(finished);
  syncPolling(entry);
  return () => {
    entry.views.delete(view);
    entry.finished.delete(finished);
    if (entry.views.size === 0) {
      // Nobody reads this site any more: a read still in flight belongs to that past visit.
      entry.epoch += 1;
      entry.inflight = null;
    }
    syncPolling(entry);
  };
}
