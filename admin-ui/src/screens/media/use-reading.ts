// The files of an upload before they are sent: one that is no picture is judged by the server first (file-form.ts), so
// that a refusal comes before a large file is read; then each is hashed, one after another, while the dialog is open,
// whatever is sent or stopped meanwhile.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import { JUDGED_AT_ONCE, judge } from './file-form';
import { hashOf, storedFileOf } from './hash-file';
import { FILES_MAX, type UploadRow, isAddedAsPicture, rowsFor } from './upload-rows';
import type { Rows } from './use-rows';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isUnread = (row: UploadRow): boolean => row.stored === null && row.unusable === null;
const isUnjudged = (row: UploadRow): boolean => isUnread(row) && row.form === null && !isAddedAsPicture(row);

/** Whole percents: a row is drawn again a hundred times at most. */
export const wholePercent = (share: number): number => Math.floor(share * 100) / 100;

async function readFile({ file, form }: UploadRow, reading: Parameters<typeof hashOf>[1]) {
  if (form === null) return storedFileOf(file);
  return { sha256: await hashOf(file, reading), bytes: file.size, ...form };
}

/** Judges and reads the rows until nothing is left to do, or the signal ends it. */
function useReader(core: CoreClient, site: string, { latest, patch }: Rows) {
  /** The file that is read now, to stop when it is left out. */
  const current = useRef<{ key: number; controller: AbortController } | null>(null);

  const judgeSome = useCallback(
    async (rows: readonly UploadRow[]) => {
      const judged = await judge(core, site, rows);
      judged.forEach((answer, i) =>
        patch(rows[i]!.key, 'form' in answer ? { form: answer.form } : { unusable: answer.refused }),
      );
    },
    [core, site, patch],
  );

  const readOne = useCallback(
    async (row: UploadRow, closed: AbortSignal) => {
      const { key } = row;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, closed]);
      current.current = { key, controller };
      const onShare = (share: number) => {
        const shown = wholePercent(share);
        if (latest.current.find((each) => each.key === key)?.share !== shown) patch(key, { share: shown });
      };
      try {
        patch(key, { stored: await readFile(row, { signal, onShare }), share: null });
      } catch {
        if (!signal.aborted) patch(key, { unusable: 'The file could not be read.' });
      }
      current.current = null;
    },
    [latest, patch],
  );

  const readAll = useCallback(
    async (closed: AbortSignal) => {
      while (!closed.aborted) {
        const unjudged = latest.current.filter(isUnjudged).slice(0, JUDGED_AT_ONCE);
        const next = latest.current.find(isUnread);
        if (unjudged.length > 0) await judgeSome(unjudged);
        else if (next) await readOne(next, closed);
        else return;
      }
    },
    [latest, judgeSome, readOne],
  );

  const stopReading = useCallback((key: number) => {
    if (current.current?.key === key) current.current.controller.abort();
  }, []);
  return { readAll, stopReading };
}

export function useReading(core: CoreClient, site: string, rows: Rows) {
  const { latest, update, patch } = rows;
  const { readAll, stopReading } = useReader(core, site, rows);
  const nextKey = useRef(1);
  const isWorking = useRef(false);
  const closed = useRef(new AbortController());
  const [leftOut, setLeftOut] = useState(0);
  /** Why the server could not be asked about the files; they are not read before that. */
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    closed.current = new AbortController();
    return () => closed.current.abort();
  }, []);

  async function work() {
    if (isWorking.current) return;
    isWorking.current = true;
    setProblem(null);
    let signal: AbortSignal;
    do {
      ({ signal } = closed.current);
      await readAll(signal).catch((error: unknown) => setProblem(messageOf(error)));
      // Closed and open again (as React does in development): what was given up is read after all.
    } while (signal.aborted && !closed.current.signal.aborted);
    isWorking.current = false;
  }

  function add(files: readonly File[]) {
    const room = FILES_MAX - latest.current.length;
    setLeftOut(Math.max(0, files.length - room));
    const added = rowsFor(files.slice(0, room), latest.current, nextKey.current);
    nextKey.current += added.length;
    update((all) => [...all, ...added]);
    void work();
  }

  /** Adds a file that was refused as one of its format as one that is only downloaded. */
  function asDownload({ key }: UploadRow) {
    const afresh = { unusable: null, stored: null, form: null, share: null, plan: null, session: null };
    patch(key, { ...afresh, asDownload: true, state: { kind: 'ready' } });
    void work();
  }

  return { add, asDownload, stopReading, leftOut, problem, retry: () => void work() };
}
