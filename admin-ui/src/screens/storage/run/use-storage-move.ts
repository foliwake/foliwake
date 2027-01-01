// The site's storage move as the Storage tab follows it (`sites.storageMove`), with Stop and Resume. It is
// read every second while it runs or a Stop or Resume settles, and every 30 seconds otherwise, only while
// the tab is mounted and the page visible, with a growing pause after failed reads (use-polling.ts); a
// Start reads at once. What was copied, and when, is kept while the copy runs, so the time left is
// measured, never guessed. Only the answer to the latest read is shown, so a slow older read never puts
// back a state the move has left, and never holds up Stop or Resume (latest-read.ts). `onSettled` is called
// when a run ends, stops or fails, or a move is first seen finished, so the summary is read again.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MoveView } from '../../../api/storage-move-types';
import { latestReads } from './latest-read';
import { isActive, settlesSummary, type CopySample } from './run-texts';

import { usePolling } from '@/lib/use-polling';

/** While a move runs, or a Stop or Resume is on its way: every second. */
const ACTIVE_MS = 1_000;
/** Otherwise every 30 seconds, so a move started elsewhere (the CLI) shows within half a minute. */
const IDLE_MS = 30_000;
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

/** The reads of the move in order (latest-read.ts): `refresh` waits until it is settled, `poll` until answered. */
function useMoveReads(core: CoreClient, siteId: string, apply: (move: MoveView | null) => void) {
  return useMemo(() => {
    const reads = latestReads(async () => (await core.storageMove(siteId)).move, apply);
    const refresh = () => reads.read().settled;
    const poll = () => reads.read().answered;
    return { refresh, poll, invalidate: reads.invalidate };
  }, [core, siteId, apply]);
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
  const { refresh, poll, invalidate } = useMoveReads(core, siteId, apply);

  useEffect(() => {
    last.current = undefined;
    setRead({ state: 'loading' });
    void refresh();
  }, [refresh]);
  // Fast while a move runs, and while a Stop or Resume waits for the move to change.
  const fast = (read.state === 'ready' && isActive(read.move)) || action.state === 'busy';
  usePolling(poll, fast ? ACTIVE_MS : IDLE_MS);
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
