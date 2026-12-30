// The state of the upload dialog: the files are read (use-reading.ts), the server is asked about their paths, and they
// are sent one after another, each as a change of its own (change-run.ts).
import { useCallback, useEffect, useRef, useState } from 'react';

import { cancelUpload, sendFile } from '../../api/catalog-upload';
import type { AdminApi } from '../../api/client';
import type { CoreClient } from '../../api/core';
import { sendOriginal } from '../../api/media-files';
import type { PlannedFile } from '../../api/media-types';
import { ChangeRun } from './change-run';
import { newRequestId } from './request-id';
import { type UploadRow, isAddedAsVideo, isPartlySent, isSendable, pathOf, unplanned } from './upload-rows';
import { callsOf } from './use-change';
import { useReading, wholePercent } from './use-reading';
import { type Rows, useRows } from './use-rows';

export interface UploadTarget {
  api: AdminApi;
  core: CoreClient;
  site: string;
}

/** The most files one question to the server names (`media.createPlan`). */
const PLAN_MAX = 20;
const PLAN_DELAY_MS = 250;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Asks the server about every row whose path it has not judged yet, a moment after the last change. */
function usePlans({ core, site }: UploadTarget, { rows, update }: Rows, folder: string, isRunning: boolean) {
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const asked = unplanned(rows, folder).slice(0, PLAN_MAX);
    if (asked.length === 0 || isRunning) return;
    let isCurrent = true;
    const ask = async () => {
      const files = asked.map((row) => ({ path: pathOf(row, folder), file: row.stored! }));
      try {
        const { files: plans } = await core.mediaCreatePlan(site, files);
        if (!isCurrent) return;
        const byKey = new Map(asked.map((row, i) => [row.key, { ...(plans[i] as PlannedFile), path: files[i]!.path }]));
        setProblem(null);
        update((all) => all.map((row) => ({ ...row, plan: byKey.get(row.key) ?? row.plan })));
      } catch (error) {
        if (isCurrent) setProblem(messageOf(error));
      }
    };
    const timer = window.setTimeout(() => void ask(), PLAN_DELAY_MS);
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [core, site, rows, folder, update, attempt, isRunning]);
  return { problem, retry: () => setAttempt((n) => n + 1) };
}

/** How the bytes of a row get into the storage: a picture whole, as ever; any other file as the server asks for it. */
function storing({ api, site }: UploadTarget, { patch }: Rows, { key, file, form, stored }: UploadRow) {
  if (form === null) return (signal: AbortSignal) => sendOriginal(api, site, stored!, file, signal);
  const onShare = (share: number) => patch(key, { share: wholePercent(share) });
  const onSession = (session: string) => patch(key, { session });
  return (signal: AbortSignal) => sendFile(api, site, stored!, file, { signal, onShare, onSession });
}

/** The changes of the rows, one at a time. */
function useSending(target: UploadTarget, state: Rows, folder: string, onSaved: () => void) {
  const { latest, patch } = state;
  const runs = useRef(new Map<number, ChangeRun>());
  const running = useRef<ChangeRun | null>(null);
  const isStopping = useRef(false);
  const [isRunning, setIsRunning] = useState(false);
  const stop = useCallback(() => {
    isStopping.current = true;
    running.current?.stop();
  }, []);
  useEffect(() => stop, [stop]);

  /** The change of a row: the one that stands while its outcome is unknown, else one of what the row says now. */
  function runOf(row: UploadRow): ChangeRun {
    const standing = runs.current.get(row.key);
    if (standing && row.state.kind === 'unknown') return standing;
    const { core, site } = target;
    const file = row.stored!;
    const payload = {
      path: pathOf(row, folder),
      file,
      title: row.title,
      ...(row.isKept ? { allowDuplicate: true } : {}),
    };
    const store = storing(target, state, row);
    const made = { site, request: newRequestId(), procedure: 'create' as const, payload };
    const run = new ChangeRun(made, { ...callsOf(core, site), store }, (now) =>
      // After a refusal the server is asked about the path again: somebody may have taken it.
      patch(row.key, {
        state: now,
        leaving: null,
        sentPath: payload.path,
        ...(now.kind === 'refused' ? { plan: null } : {}),
      }),
    );
    runs.current.set(row.key, run);
    return run;
  }

  async function start() {
    isStopping.current = false;
    setIsRunning(true);
    const tried = new Set<number>();
    // A video that is added meanwhile waits for the next time: use-first-video.ts may have something to say before.
    const videos = new Set(latest.current.filter(isAddedAsVideo).map(({ key }) => key));
    const isNext = (row: UploadRow) =>
      !tried.has(row.key) && (!isAddedAsVideo(row) || videos.has(row.key)) && isSendable(row, latest.current, folder);
    const next = () => latest.current.find(isNext);
    for (let row = next(); row && !isStopping.current; row = next()) {
      tried.add(row.key);
      running.current = runOf(row);
      await running.current.run();
      running.current = null;
    }
    setIsRunning(false);
    onSaved();
  }
  return { start, stop, isRunning };
}

export function useUpload(target: UploadTarget, folder: string, dropped: File[], onSaved: () => void) {
  const state = useRows();
  const { rows, update, patch } = state;
  const { add, asDownload, stopReading, leftOut, ...reading } = useReading(target.core, target.site, state);
  const { start, stop, isRunning } = useSending(target, state, folder, onSaved);
  const plans = usePlans(target, state, folder, isRunning);

  // The files the dialog was opened with, once.
  const isTaken = useRef(false);
  useEffect(() => {
    if (isTaken.current || dropped.length === 0) return;
    isTaken.current = true;
    void add(dropped);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const drop = (key: number) => update((all) => all.filter((row) => row.key !== key));

  /** Leaves a file out, once the server gave up what it has of it. When it did not, the row says so and stays. */
  async function remove(row: UploadRow) {
    const { key, session } = row;
    stopReading(key);
    if (session === null || !isPartlySent(row)) return drop(key);
    patch(key, { leaving: 'asked' });
    await cancelUpload(target.api, session).then(
      () => drop(key),
      (error: unknown) => patch(key, { leaving: { failed: messageOf(error) } }),
    );
  }

  const again = { state: { kind: 'ready' } } as const;
  return {
    rows,
    /** Why the server could not be asked about the files or their paths. */
    planProblem: reading.problem ?? plans.problem,
    retryPlan: reading.problem === null ? plans.retry : reading.retry,
    /** Files of the last choice over the most an upload takes. */
    leftOut,
    isRunning,
    add,
    start,
    stop,
    rename: (key: number, name: string) => patch(key, { name, ...again }),
    keep: (key: number, isKept: boolean) => patch(key, { isKept, ...again }),
    asDownload,
    remove,
    /** Takes back that a file is left out, which the server could not be told. */
    keepAfterAll: (key: number) => patch(key, { leaving: null }),
  };
}

export type Upload = ReturnType<typeof useUpload>;
