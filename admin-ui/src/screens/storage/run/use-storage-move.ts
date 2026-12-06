// The site's storage move as the Storage tab follows it (`sites.storageMove`): read every second while it
// runs and every 5 seconds otherwise, with Stop and Resume. What was copied, and when, is kept while the copy
// runs, so the time left is measured, never guessed. `onSettled` is called when a run ends, stops or fails,
// so the summary is read again (after the switch it names the new place).
import { useCallback, useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MoveView } from '../../../api/storage-move-types';
import { isActive, type CopySample } from './run-texts';

const ACTIVE_MS = 1_000;
const IDLE_MS = 5_000;
/** The samples kept for the time left: about the last minute. */
const KEPT_SAMPLES = 60;

export type MoveRead = { state: 'loading' } | { state: 'ready'; move: MoveView | null };

export type MoveAction =
  { state: 'idle' } | { state: 'busy'; what: 'stop' | 'resume' } | { state: 'failed'; message: string };

const messageOf = (error: unknown, fallback: string): string => (error instanceof Error ? error.message : fallback);

/** Keeps the copy's samples of the same move; starts again on another move or step. */
function nextSamples(samples: CopySample[], before: MoveView | null, move: MoveView | null): CopySample[] {
  if (!move || move.step !== 'copy' || move.state !== 'running') return [];
  const same = before?.id === move.id && before.step === 'copy';
  const sample = { at: Date.now(), bytes: move.bytes.copied };
  return [...(same ? samples : []), sample].slice(-KEPT_SAMPLES);
}

/** Reads the move again after `delay`, for as long as the tab is open. */
function usePolling(read: () => Promise<void>, delay: number) {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await read();
      if (!stopped) timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), delay);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [read, delay]);
}

export function useStorageMove(core: CoreClient, siteId: string, onSettled: () => void) {
  const [read, setRead] = useState<MoveRead>({ state: 'loading' });
  const [samples, setSamples] = useState<CopySample[]>([]);
  const [action, setAction] = useState<MoveAction>({ state: 'idle' });
  const last = useRef<MoveView | null>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  const refresh = useCallback(async () => {
    let move: MoveView | null;
    try {
      move = (await core.storageMove(siteId)).move;
    } catch {
      return; // A failed read keeps what was shown; the next one tries again.
    }
    const before = last.current;
    last.current = move;
    setSamples((kept) => nextSamples(kept, before, move));
    setRead({ state: 'ready', move });
    if (isActive(before) && !isActive(move)) settled.current();
  }, [core, siteId]);

  useEffect(() => {
    setRead({ state: 'loading' });
    void refresh();
  }, [refresh]);
  const active = read.state === 'ready' && isActive(read.move);
  usePolling(refresh, active ? ACTIVE_MS : IDLE_MS);

  const act = useCallback(
    async (what: 'stop' | 'resume') => {
      const move = last.current;
      if (!move) return;
      setAction({ state: 'busy', what });
      try {
        if (what === 'stop') await core.stopStorageMove(siteId, move.id);
        else await core.resumeStorageMove(siteId, move.id);
        setAction({ state: 'idle' });
      } catch (error) {
        setAction({ state: 'failed', message: messageOf(error, 'The move could not be reached.') });
      }
      await refresh();
    },
    [core, refresh, siteId],
  );

  return { read, samples, action, refresh, stop: () => void act('stop'), resume: () => void act('resume') };
}

export type StorageMoveRun = ReturnType<typeof useStorageMove>;
