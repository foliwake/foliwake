// What the path strip shows, read the same way on Pages and Overview (design 2026-11-13 §6, owner
// decision 7): the release view, the site's jobs and the sources' pending edits. No «Reload»: the
// screen reads its state itself — the edits waiting every 60 s while the tab is visible (and on
// return to it, use-pending.ts), the release view again within seconds of a preview or publication made
// anywhere (use-site-refs.ts), when an operation of the site ends, and while a cache update of live is
// pending. A failed read keeps the previous state («Showing data from …», ReadError.tsx).
//
// It also owns «Update preview»: starting it, following the fetch, the result banner's numbers
// (TakeOutcome.tsx) and the pending re-checks after it (at once; 10 s later for deferred files).
import { useCallback, useEffect, useRef, useState } from 'react';

import type { Job, ReleaseView, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { useOperations, type Operations } from '../../operations';
import type { PathStripProps } from './strip-props';
import { liveAddress, livePagesOf } from './live-pages';
import { sourceRows, step1, step2, step3, type Step1 } from './path-state';
import { isNewer, refsOf, shownAfter } from './site-refs';
import { usePending, type PendingState } from './use-pending';
import { useSiteRefs } from './use-site-refs';

type View = Extract<ReleaseView, { available: true }>;

/** A deferred file (still being saved during the fetch) is checked again this long after it. */
const DEFERRED_RECHECK_MS = 10_000;

/** What the strip is drawn from. */
export type StripBase = PathStripProps;

export interface TakeState {
  /** The finished fetch whose result is shown (this tab's, else the last one seen ending here). */
  resultJob: Job | null;
  /** What the check promised when this tab started that fetch (null: started elsewhere). */
  expected: number | null;
  /** Whether this tab started it (focus moves to its result). */
  mine: boolean;
  dismiss: () => void;
}

export interface SitePath {
  /** The release view on the screen. */
  release: ReleaseView | null;
  view: View | null;
  /** The newest one that was read: another than `view` while a later preview waits to be shown (`isNewer`). */
  now: View | null;
  isNewer: boolean;
  /** The last read of the release view failed (the previous one, if any, stays in `release`). */
  loadError: string | null;
  /** When the shown release view was read successfully. */
  releaseOkAt: string | null;
  /** When the release view was last read. */
  releaseReadAt: string | null;
  loading: boolean;
  /** Reads it again; `isShown`: and shows it, whatever was chosen. Whether that succeeded. */
  loadRelease: (isShown?: boolean) => Promise<boolean>;
  ops: Operations;
  pending: PendingState;
  runningPreview: Job | null;
  runningPublish: Job | null;
  /** The preview fetch this tab follows (started here, or seen running). */
  followedPreview: Job | null;
  one: Step1;
  strip: StripBase;
  take: TakeState;
  /** Starts «Update preview» for every enabled snapshot source. */
  startTake: () => void;
  /** «Check now»: asks the sources again and re-reads everything the screen shows. */
  checkNow: () => void;
}

const enabledSnapshotIds = (sources: SiteView['sources']) =>
  sources.filter((s) => s.enabled && s.states.plugin === 'installed').map((s) => s.id);

/** When the CLI fetched the newest selected snapshot of these sources (step1.fetchedElsewhere). */
function lastFetchedAt(sources: SiteView['sources']): string | null {
  const times = sources.map((s) => {
    const sync = s.states.sync;
    const hasTime = typeof sync === 'object' && sync !== null && 'selected_at' in sync;
    return hasTime ? (sync as { selected_at?: string }).selected_at : null;
  });
  return times.filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;
}

/**
 * Numbers the reads as they begin. An answer counts only while no later read has answered: a late one would put an
 * older preview back on the screen, and what was selected for the newer one would be lost.
 */
function useReadOrder() {
  const begun = useRef(0);
  const answered = useRef(0);
  const begin = useCallback(() => (begun.current += 1), []);
  const isNewest = useCallback((read: number) => read === begun.current, []);
  const accept = useCallback((read: number) => {
    if (read <= answered.current) return false;
    answered.current = read;
    return true;
  }, []);
  /** Every read that is under way no longer counts. */
  const dropAll = useCallback(() => {
    answered.current = begun.current;
  }, []);
  return { begin, isNewest, accept, dropAll };
}

interface Read {
  shown: ReleaseView | null;
  newest: ReleaseView | null;
}

const UNREAD: Read = { shown: null, newest: null };

/**
 * The release view, read on demand; a failed read keeps the previous one and says when it was read. While `isChosen`,
 * the preview on the screen stays there (site-refs.ts shownAfter).
 */
function useReleaseRead(siteId: string, isChosen: () => boolean, onRead: () => void) {
  const { api } = useApp();
  const [release, setRelease] = useState(UNREAD);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [releaseOkAt, setReleaseOkAt] = useState<string | null>(null);
  const [releaseReadAt, setReleaseReadAt] = useState<string | null>(null);
  const latest = useRef({ isChosen, onRead });
  latest.current = { isChosen, onRead };
  const { begin, isNewest, accept, dropAll } = useReadOrder();
  const loadRelease = useCallback(async (isShown = false) => {
    latest.current.onRead();
    const mine = begin();
    setLoading(true);
    try {
      const answer = await api.release(siteId);
      if (!accept(mine)) return true;
      const stays = !isShown && latest.current.isChosen();
      setRelease(({ shown }) => ({ shown: shownAfter(shown, answer, stays), newest: answer }));
      const at = new Date().toISOString();
      setReleaseReadAt(at);
      setReleaseOkAt(at);
      setLoadError(null);
      return true;
    } catch (e) {
      if (accept(mine)) setLoadError(e instanceof Error ? e.message : 'The release state could not be read.');
      return false;
    } finally {
      if (isNewest(mine)) setLoading(false);
    }
  }, [api, siteId, begin, isNewest, accept]);
  const reset = useCallback(() => {
    dropAll();
    setRelease(UNREAD);
    setReleaseOkAt(null);
  }, [dropAll]);
  return { ...release, loading, loadError, releaseOkAt, releaseReadAt, loadRelease, reset };
}

/** What the strip says of live: the newest that was read, whatever preview is on the screen. */
const liveFacts = (now: View | null) => ({
  liveGeneration: now?.live?.generation ?? null,
  liveAt: now?.live?.at ?? null,
  cacheDueAt: now?.live?.delivery?.finalDueAt ?? null,
  livePages: livePagesOf(now),
  liveUrl: liveAddress(now),
});

/**
 * `onReread` runs whenever the release view is read again (opening, an operation that ended, refs
 * that moved, «Check now», Retry): a screen reads what else it shows then (Overview: the code).
 * `isChosen`: whether a person has chosen something about the preview on the screen.
 */
export function useSitePath(site: SiteView, isChosen: () => boolean, onReread: () => void): SitePath {
  const { api, reloadSite, cdn } = useApp();
  const read = useReleaseRead(site.id, isChosen, onReread);
  const { loadRelease, reset } = read;
  const unusable = Boolean(site.problem) || site.binding.status === 'unbound';

  const ops = useOperations(site.id, () => {
    void loadRelease();
    void reloadSite();
  });

  useEffect(() => {
    reset();
    if (!site.problem) void loadRelease();
  }, [loadRelease, reset, site.problem]);

  const view: View | null = read.shown?.available ? read.shown : null;
  const now: View | null = read.newest?.available ? read.newest : null;
  // Each tick also reads the jobs (another tab's fetch shows up), and the release view again while live's cache
  // update is pending: its completion moves no ref.
  const deliveryPending = now?.live?.delivery?.state === 'pending';
  const pending = usePending(site.id, !unusable, () => {
    void ops.refresh();
    if (deliveryPending) void loadRelease();
  });
  useSiteRefs(site.id, !site.problem, { shown: read.loading ? undefined : refsOf(read.newest), reread: loadRelease });

  const snapshotSources = site.sources.filter((s) => s.mode === 'snapshot');
  const runningPreview = ops.jobs.find((j) => j.kind === 'preview' && j.state === 'running') ?? null;
  const runningPublish = ops.jobs.find((j) => j.kind === 'publish' && j.state === 'running') ?? null;

  const stripInput = {
    sources: site.sources,
    pending: pending.data,
    pendingError: pending.error,
    view,
    runningPreview,
    runningPublish,
    unusable,
    readFailed: read.loadError !== null,
  };
  const one = step1(stripInput);
  const cacheConfigured = cdn.current !== 'none';
  const ofLive = { view: view && { ...view, live: now?.live ?? null }, runningPublish };
  const three = step3({ ...ofLive, cachePurgeToken: site.cachePurgeToken, cacheConfigured });

  const followed = useFollowedPreview(runningPreview, ops.jobs);
  const startTake = () => {
    const expected = one.total;
    const ids = enabledSnapshotIds(snapshotSources);
    void ops.start(() => api.preview(site.id, null, ids, 'site')).then((job) => {
      if (job) followed.started(job.id, expected);
    });
  };
  useRechecks(followed.resultJob, followed.finishedId, pending.check);

  const checkNow = () => {
    void pending.check(true);
    void loadRelease();
    void reloadSite();
  };

  const stripSources = snapshotSources.length ? snapshotSources : site.sources;
  const strip: StripBase = {
    site,
    sources: stripSources,
    one,
    rows: sourceRows(stripSources, pending.data, pending.error),
    two: step2(stripInput),
    three,
    previewAt: view?.preview?.at ?? null,
    previewBase: view?.links.preview.base ?? null,
    ...liveFacts(now),
    runningPreview,
    runningPublish,
    jobs: ops.jobs,
    checkedAt: pending.data?.checkedAt ?? null,
    checking: pending.checking,
    checkError: pending.error,
    fetchedAt: lastFetchedAt(snapshotSources),
    onTake: startTake,
    onCheck: checkNow,
  };

  return {
    release: read.shown,
    view,
    now,
    isNewer: isNewer(read.shown, read.newest),
    loadError: read.loadError,
    releaseOkAt: read.releaseOkAt,
    releaseReadAt: read.releaseReadAt,
    loading: read.loading,
    loadRelease,
    ops,
    pending,
    runningPreview,
    runningPublish,
    followedPreview: followed.job,
    one,
    strip,
    take: followed.take,
    startTake,
    checkNow,
  };
}

/** The preview fetch this tab follows, and the result banner of the last one that finished. */
function useFollowedPreview(runningPreview: Job | null, jobs: readonly Job[]) {
  const [id, setId] = useState<string | null>(null);
  const [taken, setTaken] = useState<{ job: string | null; expected: number | null; dismissed: string | null }>({
    job: null,
    expected: null,
    dismissed: null,
  });
  useEffect(() => {
    if (runningPreview) setId((current) => (current === runningPreview.id ? current : runningPreview.id));
  }, [runningPreview]);
  const job = jobs.find((j) => j.id === id) ?? null;
  const finished = job !== null && job.state !== 'running';
  const resultJob = finished && job.id !== taken.dismissed ? job : null;
  const mine = resultJob !== null && taken.job === resultJob.id;
  const started = (jobId: string, expected: number | null) => {
    setId(jobId);
    setTaken({ job: jobId, expected, dismissed: null });
  };
  const dismiss = () => setTaken((t) => ({ ...t, dismissed: resultJob?.id ?? t.dismissed }));
  const take: TakeState = { resultJob, expected: mine ? taken.expected : null, mine, dismiss };
  return { job, finishedId: finished ? job.id : null, resultJob, started, take };
}

/** §4: a finished fetch is checked again at once; a file still being saved, 10 s after it. */
function useRechecks(resultJob: Job | null, finishedId: string | null, check: PendingState['check']) {
  const deferredJob = resultJob?.result?.changes?.deferred.length ? resultJob.id : null;
  useEffect(() => {
    if (!deferredJob) return;
    const timer = window.setTimeout(() => void check(true), DEFERRED_RECHECK_MS);
    return () => window.clearTimeout(timer);
  }, [deferredJob]);
  useEffect(() => {
    if (finishedId) void check(true);
  }, [finishedId]);
}
