// The state of the upload dialog: reads and hashes the files, asks the server about their paths, and sends them one
// after another. Closing the dialog stops after the file that is being sent.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AdminApi } from '../../api/client';
import type { CoreClient } from '../../api/core';
import { sendOriginal } from '../../api/media-files';
import type { PlannedFile } from '../../api/media-types';
import { storedFileOf } from './hash-file';
import { newRequestId } from './request-id';
import { runChange } from './run-change';
import { FILES_MAX, type Progress, type UploadRow, isSendable, pathOf, rowsFor, unplanned } from './upload-rows';

export interface UploadTarget {
  api: AdminApi;
  core: CoreClient;
  site: string;
}

/** The most files one question to the server names (`media.createPlan`). */
const PLAN_MAX = 20;
const PLAN_DELAY_MS = 250;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Sends one file and names it; what became of the row. */
async function sendRow({ api, core, site }: UploadTarget, row: UploadRow, path: string): Promise<Progress> {
  const file = row.stored!;
  const request = row.request!;
  try {
    await sendOriginal(api, site, file, row.file);
  } catch (error) {
    return { at: 'failed', message: messageOf(error) };
  }
  const input = { site, request, path, file, title: row.title, ...(row.isKept ? { allowDuplicate: true } : {}) };
  const outcome = await runChange({
    send: () => core.createMedia(input),
    ask: () => core.mediaRequest(site, request),
    read: () => core.mediaItem(site, path),
  });
  if (outcome.kind === 'saved') return { at: 'saved', path: outcome.item?.path ?? path };
  return { at: outcome.kind === 'unknown' ? 'unknown' : 'failed', message: outcome.message };
}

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
function usePlans({ core, site }: UploadTarget, { rows, update }: Rows, folder: string) {
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const isRunning = rows.some(({ progress }) => progress.at === 'sending');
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

export function useUpload(target: UploadTarget, folder: string, dropped: File[], onSaved: () => void) {
  const state = useRows();
  const { rows, latest, update, patch } = state;
  const nextKey = useRef(1);
  const isStopped = useRef(false);
  const [isRunning, setIsRunning] = useState(false);
  const plans = usePlans(target, state, folder);
  useEffect(() => {
    isStopped.current = false;
    return () => void (isStopped.current = true);
  }, []);

  async function add(files: readonly File[]) {
    const added = rowsFor(files, latest.current, nextKey.current);
    nextKey.current += added.length;
    update((all) => [...all, ...added]);
    for (const { key, file, unusable } of added) {
      if (unusable !== null || isStopped.current) continue;
      const read = storedFileOf(file).then(
        (stored): Partial<UploadRow> => ({ stored, progress: { at: 'ready' } }),
        (): Partial<UploadRow> => ({ unusable: 'The file could not be read.', progress: { at: 'ready' } }),
      );
      patch(key, await read);
    }
  }

  // The files the dialog was opened with, once.
  const isTaken = useRef(false);
  useEffect(() => {
    if (isTaken.current || dropped.length === 0) return;
    isTaken.current = true;
    void add(dropped.slice(0, FILES_MAX));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function start() {
    isStopped.current = false;
    setIsRunning(true);
    const tried = new Set<number>();
    const next = () => latest.current.find((row) => !tried.has(row.key) && isSendable(row, latest.current, folder));
    for (let row = next(); row && !isStopped.current; row = next()) {
      tried.add(row.key);
      // A refused change was not saved, so the next try is a new one; an unknown one keeps its id.
      const request = row.progress.at === 'unknown' ? row.request : newRequestId();
      patch(row.key, { request, progress: { at: 'sending' } });
      const progress = await sendRow(target, { ...row, request }, pathOf(row, folder));
      // After a failure the server is asked about the path again: somebody may have taken it.
      patch(row.key, progress.at === 'failed' ? { progress, plan: null } : { progress });
    }
    setIsRunning(false);
    onSaved();
  }

  return {
    rows,
    planProblem: plans.problem,
    retryPlan: plans.retry,
    isRunning,
    add,
    start,
    stop: () => void (isStopped.current = true),
    rename: (key: number, name: string) => patch(key, { name, progress: { at: 'ready' } }),
    keep: (key: number, isKept: boolean) => patch(key, { isKept, progress: { at: 'ready' } }),
    remove: (key: number) => update((all) => all.filter((row) => row.key !== key)),
  };
}

export type Upload = ReturnType<typeof useUpload>;
