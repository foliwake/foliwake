// The code rollout of a site as the Code screen reads it (GET /api/sites/:id/code-rollout): live, the
// next release, the last deploy, and a Release or rollback this page started. Its result is shown only
// while live and the waiting release are what they were when it finished; a reload, or any later change
// (another deploy, another tab's release), ends it, so an old result never stands beside new state.
import { useCallback, useEffect, useRef, useState } from 'react';

import { useApp } from '../../app-context';
import type { CodeRolloutReady, CodeRolloutView } from '../../api/types';
import { activeDeploy, useCoreOperations } from '../../core-operations';

const POLL_MS = 1500;

export type Run = NonNullable<CodeRolloutReady['run']>;

/** The rollout view, read when the screen opens and on `load`; a failed read keeps the last one. */
function useRolloutView(siteId: string) {
  const app = useApp();
  const [view, setView] = useState<CodeRolloutView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setView(await app.api.codeRollout(siteId));
      setProblem(null);
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [app.api, siteId]);
  useEffect(() => {
    void load();
  }, [load]);
  return { view, problem, setProblem, load };
}

export function useCodeRollout(siteId: string, onChanged: () => void) {
  const app = useApp();
  const { view, problem, setProblem, load } = useRolloutView(siteId);
  // The run this page started: its result is shown only while live and the waiting release are what
  // they were when it finished (`seen`); an explicit Refresh, a reload, or any later change (another
  // deploy, another tab's release) ends it, so an old result never stands beside new state.
  const [mine, setMine] = useState<{ startedAt: string; seen: string | null } | null>(null);
  const running = Boolean(view?.run && !view.run.finishedAt);
  // «Deploying»: the site's running `code deploy` as core records it (its steps and stage), or a page
  // rebuild against new code that the rollout view reports running (`lastAttempt`). The rebuild's
  // commit is named only without a deploy operation: nothing links a `lastAttempt` to the operation,
  // which may still be preparing code while `lastAttempt` describes an earlier rebuild.
  const operations = useCoreOperations(siteId);
  const deployOperation = activeDeploy(operations.operations);
  const ready = view?.available ? view : null;
  const rebuilding = ready && !ready.pending && ready.lastAttempt?.state === 'running' ? ready.lastAttempt : null;
  const deploying =
    deployOperation || rebuilding ? { operation: deployOperation, attempt: deployOperation ? null : rebuilding } : null;
  // Read again while a Release / Roll back of this page runs, and while code is being deployed: the
  // «Deploying» card must turn into the next state (or go) when the deploy ends.
  const following = running || deploying !== null;
  const deployId = deployOperation?.id ?? null;
  const lastDeployId = useRef(deployId);
  useEffect(() => {
    // The deploy just ended: what it left (held, ready) is read once more.
    if (lastDeployId.current && !deployId) void load().then(onChanged);
    lastDeployId.current = deployId;
  }, [deployId, load, onChanged]);
  useEffect(() => {
    if (!following) return undefined;
    const timer = setTimeout(() => void load().then(onChanged), POLL_MS);
    return () => clearTimeout(timer);
  }, [following, view, load, onChanged]);
  const state = view?.available ? `${view.live?.siteRelease ?? ''}|${view.pending?.previewRelease ?? ''}` : null;
  useEffect(() => {
    if (!mine || !view?.run || view.run.startedAt !== mine.startedAt || !view.run.finishedAt) return;
    if (mine.seen === null) setMine({ ...mine, seen: state });
    else if (state !== mine.seen) setMine(null);
  }, [mine, view, state]);
  const act = async (start: () => Promise<Run | null | undefined>) => {
    try {
      const run = await start();
      if (run?.startedAt) setMine({ startedAt: run.startedAt, seen: null });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
    await load();
  };
  // Reload reads the operations too: a deploy started since (by the CLI) shows its progress, and a
  // failed read of them gets another try.
  const reloadOperations = operations.reload;
  const refresh = useCallback(async () => {
    setMine((current) =>
      current && view?.run?.startedAt === current.startedAt && !view.run.finishedAt ? current : null,
    );
    await Promise.all([load(), reloadOperations()]);
  }, [load, reloadOperations, view]);
  const shown =
    mine && view?.run && view.run.startedAt === mine.startedAt && (mine.seen === null || mine.seen === state)
      ? view.run
      : null;
  return {
    view,
    problem,
    operationsProblem: operations.error,
    running,
    deploying,
    run: shown,
    act,
    reload: refresh,
    /** Reads live and the next release again, without ending the result shown. */
    reread: load,
  };
}

export type CodeRollout = ReturnType<typeof useCodeRollout>;
