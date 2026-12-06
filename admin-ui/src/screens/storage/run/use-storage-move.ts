// The site's storage move as the Storage tab follows it (`sites.storageMove`): read every second while it
// runs and every 5 seconds otherwise, with Stop and Resume. What was copied, and when, is kept while the copy
// runs, so the time left is measured, never guessed. Only the answer to the latest read is shown, so a slow
// older read never puts back a state the move has left. `onSettled` is called when a run ends, stops or
// fails, or a move is first seen finished, so the summary is read again (after the switch it names the
// new place).
import { useCallback, useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MoveView } from '../../../api/storage-move-types';
import { isActive, settlesSummary, type CopySample } from './run-texts';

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

/**
 * The reads of the move in order: only the answer to the latest read is shown, older ones are dropped. A
 * dropped read resolves when the read that replaced it does, so whoever waits for it sees the newer answer.
 */
function useLatestRead(core: CoreClient, siteId: string, apply: (move: MoveView | null) => void) {
  const issued = useRef(0);
  const latest = useRef<Promise<void> | null>(null);
  const read = useCallback((): Promise<void> => {
    const mine = ++issued.current;
    const own: { pending?: Promise<void> } = {};
    own.pending = (async () => {
      let move: MoveView | null;
      try {
        move = (await core.storageMove(siteId)).move;
      } catch {
        return; // A failed read keeps what was shown; the next one tries again.
      }
      if (mine === issued.current) return apply(move);
      if (latest.current !== own.pending) await latest.current;
    })();
    latest.current = own.pending;
    return own.pending;
  }, [core, siteId, apply]);
  /** Drops every read still on its way (a Stop or Resume is about to change the move). */
  const invalidate = useCallback(() => void (issued.current += 1), []);
  return { read, invalidate };
}

export function useStorageMove(core: CoreClient, siteId: string, onSettled: () => void) {
  const [read, setRead] = useState<MoveRead>({ state: 'loading' });
  const [samples, setSamples] = useState<CopySample[]>([]);
  const [action, setAction] = useState<MoveAction>({ state: 'idle' });
  const last = useRef<MoveView | null | undefined>(undefined);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  const apply = useCallback((move: MoveView | null) => {
    const before = last.current;
    last.current = move;
    setSamples((kept) => nextSamples(kept, before ?? null, move));
    setRead({ state: 'ready', move });
    if (before !== undefined && settlesSummary(before, move)) settled.current();
  }, []);
  const { read: refresh, invalidate } = useLatestRead(core, siteId, apply);

  useEffect(() => {
    last.current = undefined;
    setRead({ state: 'loading' });
    void refresh();
  }, [refresh]);
  const active = read.state === 'ready' && isActive(read.move);
  usePolling(refresh, active ? ACTIVE_MS : IDLE_MS);
  const act = useMoveAction(core, siteId, { last, setAction, invalidate, refresh });

  return { read, samples, action, refresh, stop: () => void act('stop'), resume: () => void act('resume') };
}

interface ActionParts {
  last: { current: MoveView | null | undefined };
  setAction: (action: MoveAction) => void;
  invalidate: () => void;
  refresh: () => Promise<void>;
}

/**
 * Stop and Resume. One at a time: a lock taken at the click (before React draws the button busy) and held
 * until the move was read again, so a second click while the first one settles sends nothing.
 */
function useMoveAction(core: CoreClient, siteId: string, { last, setAction, invalidate, refresh }: ActionParts) {
  const locked = useRef(false);
  return useCallback(
    async (what: 'stop' | 'resume') => {
      const move = last.current;
      if (!move || locked.current) return;
      locked.current = true;
      setAction({ state: 'busy', what });
      invalidate();
      let outcome: MoveAction = { state: 'idle' };
      try {
        if (what === 'stop') await core.stopStorageMove(siteId, move.id);
        else await core.resumeStorageMove(siteId, move.id);
      } catch (error) {
        outcome = { state: 'failed', message: messageOf(error, 'The move could not be reached.') };
      }
      await refresh();
      setAction(outcome);
      locked.current = false;
    },
    [core, invalidate, last, refresh, setAction, siteId],
  );
}

export type StorageMoveRun = ReturnType<typeof useStorageMove>;
