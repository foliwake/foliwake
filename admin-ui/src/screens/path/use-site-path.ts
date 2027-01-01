// What the path strip of Pages shows (design 2026-11-13 §6, owner
// decision 7): the release view, the site's jobs and the sources' pending edits. No «Reload»: the
// screen reads its state itself — the cheap pending check every 60 s while the tab is visible (and on
// return to it, use-pending.ts), the release view again within seconds of a preview or publication made
// elsewhere (use-site-refs.ts), when an operation of the site ends, and while a cache update of live is
// pending. A failed read keeps the previous state («Showing data from …», ReadError.tsx).
//
// It also owns «Update preview»: starting it, following the fetch, the result banner's numbers
// (TakeOutcome.tsx) and the pending re-checks after it (at once; 10 s later for deferred files).
import { useCallback, useEffect, useRef, useState } from 'react';

import type { Job, ReleaseView, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { useOperations, type Operations } from '../../operations';
import type { PathStripProps } from './strip-props';
import { sourceRows, step1, step2, step3, type Step1 } from './path-state';
import { type Shown, UNREAD, shownAfter } from './site-refs';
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
  release: ReleaseView | null;
  view: View | null;
  /** A later preview than the one on the screen, which stays because something was chosen in it (null: none). */
  newer: string | null;
  /** The last read of the release view failed (the previous one, if any, stays in `release`). */
  loadError: string | null;
  /** When the shown release view was read successfully. */
  releaseOkAt: string | null;
  /** When the release view was last read. */
  releaseReadAt: string | null;
  loading: boolean;
  /** Reads it again and answers it (null: that failed). `isAsked`: a later preview is shown whatever was chosen. */
  loadRelease: (isAsked?: boolean) => Promise<ReleaseView | null>;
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

/**
 * The release view, read on demand and when the preview or live moved; a failed read, also one whose answer is that the
 * storage cannot be read, keeps the previous one and says when it was read. While `isChosen`, the preview on the
 * screen stays there (site-refs.ts).
 */
function useReleaseRead(siteId: string, isEnabled: boolean, isChosen: () => boolean, onRead: () => void) {
  const { api } = useApp();
  const [shown, setShown] = useState<Shown>(UNREAD);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [releaseOkAt, setReleaseOkAt] = useState<string | null>(null);
  const [releaseReadAt, setReleaseReadAt] = useState<string | null>(null);
  const hasView = shown.release?.available === true;
  const latest = useRef({ isChosen, onRead, hasView });
  latest.current = { isChosen, onRead, hasView };
  const { begin, isNewest, accept, dropAll } = useReadOrder();
  const loadRelease = useCallback(async (isAsked = false) => {
    latest.current.onRead();
    const mine = begin();
    setLoading(true);
    try {
      const answer = await api.release(siteId);
      if (!accept(mine)) return answer;
      if (!answer.available && latest.current.hasView) {
        setLoadError(answer.reason);
        return answer;
      }
      const stays = !isAsked && latest.current.isChosen();
      setShown((before) => shownAfter(before, answer, stays));
      const at = new Date().toISOString();
      setReleaseReadAt(at);
      setReleaseOkAt(at);
      setLoadError(null);
      return answer;
    } catch (e) {
      if (accept(mine)) setLoadError(e instanceof Error ? e.message : 'The release state could not be read.');
      return null;
    } finally {
      if (isNewest(mine)) setLoading(false);
    }
  }, [api, siteId, begin, isNewest, accept]);
  const reset = useCallback(() => {
    dropAll();
    setShown(UNREAD);
    setReleaseOkAt(null);
  }, [dropAll]);
  useSiteRefs(siteId, isEnabled, { shown, isLoading: loading, reread: loadRelease });
  return { ...shown, loading, loadError, releaseOkAt, releaseReadAt, loadRelease, reset };
}

/**
 * `onReread` runs whenever the release view is read again (opening, an operation that ended, refs
 * that moved, «Check now», Retry): a screen reads what else it shows then (the code).
 * `isChosen`: whether a person has chosen something about the preview on the screen.
 */
export function useSitePath(site: SiteView, isChosen: () => boolean, onReread: () => void): SitePath {
  const { api, reloadSite, cdn } = useApp();
  const { reset, ...read } = useReleaseRead(site.id, !site.problem, isChosen, onReread);
  const { loadRelease } = read;
  const unusable = Boolean(site.problem) || site.binding.status === 'unbound';

  const ops = useOperations(site.id, () => {
    void loadRelease();
    void reloadSite();
  });

  useEffect(() => {
    reset();
    if (!site.problem) void loadRelease();
  }, [loadRelease, reset, site.problem]);

  const view: View | null = read.release?.available ? read.release : null;
  // Each tick also reads the jobs (another tab's fetch shows up), and the release view again when the
  // refs moved (a CLI fetch, a preview or a publication elsewhere) or while live's cache update is
  // pending (its completion moves no ref).
  const deliveryPending = view?.live?.delivery?.state === 'pending';
  const pending = usePending(site.id, !unusable, (moved) => {
    void ops.refresh();
    if (!moved && !deliveryPending) return;
    void loadRelease();
    if (moved) void reloadSite();
  });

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
  const three = step3({ view, runningPublish, cachePurgeToken: site.cachePurgeToken, cacheConfigured });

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
    liveGeneration: view?.live?.generation ?? null,
    liveAt: view?.live?.at ?? null,
    cacheDueAt: view?.live?.delivery?.finalDueAt ?? null,
    previewBase: view?.links.preview.base ?? null,
    liveBase: view?.links.live.base ?? null,
    isLiveEmpty: view?.live?.isEmpty === undefined ? false : view.live.isEmpty,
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
    ...read,
    view,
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
