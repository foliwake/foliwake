// The state of the upload dialog: reads and hashes the files, asks the server about their paths, and sends them one
// after another, each as a change of its own (change-run.ts).
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AdminApi } from '../../api/client';
import type { CoreClient } from '../../api/core';
import { sendOriginal } from '../../api/media-files';
import type { PlannedFile } from '../../api/media-types';
import { ChangeRun } from './change-run';
import { storedFileOf } from './hash-file';
import { newRequestId } from './request-id';
import { FILES_MAX, type UploadRow, isSendable, pathOf, rowsFor, unplanned } from './upload-rows';
import { callsOf } from './use-change';

export interface UploadTarget {
  api: AdminApi;
  core: CoreClient;
  site: string;
}

/** The most files one question to the server names (`media.createPlan`). */
const PLAN_MAX = 20;
const PLAN_DELAY_MS = 250;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The rows, always the latest ones, for work that runs across renders. */
function useRows() {
  const [rows, setRows] = useState<UploadRow[]>([]);
  const latest = useRef(rows);
  const update = useCallback((change: (rows: UploadRow[]) => UploadRow[]) => {
    latest.current = change(latest.current);
    setRows(latest.current);
  }, []);
  const patch = useCallback(
    (key: number, change: Partial<UploadRow>) =>
      update((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row))),
    [update],
  );
  return { rows, latest, update, patch };
}

type Rows = ReturnType<typeof useRows>;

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

/** Files read one after another for as long as the dialog is open, whatever is sent or stopped meanwhile. */
function useReading({ latest, update, patch }: Rows) {
  const nextKey = useRef(1);
  const isClosed = useRef(false);
  const [leftOut, setLeftOut] = useState(0);
  useEffect(() => {
    isClosed.current = false;
    return () => void (isClosed.current = true);
  }, []);

  async function add(files: readonly File[]) {
    const room = FILES_MAX - latest.current.length;
    setLeftOut(Math.max(0, files.length - room));
    const added = rowsFor(files.slice(0, room), latest.current, nextKey.current);
    nextKey.current += added.length;
    update((all) => [...all, ...added]);
    for (const { key, file, unusable } of added) {
      if (unusable !== null) continue;
      if (isClosed.current) return;
      const read = storedFileOf(file).then(
        (stored): Partial<UploadRow> => ({ stored }),
        (): Partial<UploadRow> => ({ unusable: 'The file could not be read.' }),
      );
      patch(key, await read);
    }
  }
  return { add, leftOut };
}

/** The changes of the rows, one at a time. */
function useSending(target: UploadTarget, { latest, patch }: Rows, folder: string, onSaved: () => void) {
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
    const { api, core, site } = target;
    const file = row.stored!;
    const payload = {
      path: pathOf(row, folder),
      file,
      title: row.title,
      ...(row.isKept ? { allowDuplicate: true } : {}),
    };
    const store = (signal: AbortSignal) => sendOriginal(api, site, file, row.file, signal);
    const made = { site, request: newRequestId(), procedure: 'create' as const, payload };
    const run = new ChangeRun(made, { ...callsOf(core, site), store }, (state) =>
      // After a refusal the server is asked about the path again: somebody may have taken it.
      patch(row.key, { state, sentPath: payload.path, ...(state.kind === 'refused' ? { plan: null } : {}) }),
    );
    runs.current.set(row.key, run);
    return run;
  }

  async function start() {
    isStopping.current = false;
    setIsRunning(true);
    const tried = new Set<number>();
    const next = () => latest.current.find((row) => !tried.has(row.key) && isSendable(row, latest.current, folder));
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
  const { add, leftOut } = useReading(state);
  const { start, stop, isRunning } = useSending(target, state, folder, onSaved);
  const plans = usePlans(target, state, folder, isRunning);

  // The files the dialog was opened with, once.
  const isTaken = useRef(false);
  useEffect(() => {
    if (isTaken.current || dropped.length === 0) return;
    isTaken.current = true;
    void add(dropped);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const again = { state: { kind: 'ready' } } as const;
  return {
    rows,
    planProblem: plans.problem,
    retryPlan: plans.retry,
    /** Files of the last choice over the most an upload takes. */
    leftOut,
    isRunning,
    add,
    start,
    stop,
    rename: (key: number, name: string) => patch(key, { name, ...again }),
    keep: (key: number, isKept: boolean) => patch(key, { isKept, ...again }),
    remove: (key: number) => update((all) => all.filter((row) => row.key !== key)),
  };
}

export type Upload = ReturnType<typeof useUpload>;
