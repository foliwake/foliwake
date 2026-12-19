// The site's storage move as the Storage tab follows it (`sites.storageMove`), with Stop, Resume and Cancel.
// It is read every second while it runs or is cancelled, or while a Stop, Resume or Cancel settles, and every
// 30 seconds otherwise, only while the tab is mounted and the page visible, with a growing pause after failed
// reads (use-polling.ts); a Start reads at once. What was copied, and when, is kept while the copy runs, so
// the time left is measured, never guessed. Only the answer to the latest read is shown, so a slow older read
// never puts back a state the move has left, and never holds up an action (latest-read.ts). `onSettled` is
// called when a run ends, stops or fails, or a move is first seen finished, so the summary is read again.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../../api/client';
import type { CoreClient } from '../../../api/core';
import type { MoveView } from '../../../api/storage-move-types';
import { latestReads } from './latest-read';
import { usePolling } from './use-polling';
import { isActive, settlesSummary, type CopySample } from './run-texts';

/** While a move runs, or a Stop or Resume is on its way: every second. */
const ACTIVE_MS = 1_000;
/** Otherwise every 30 seconds, so a move started elsewhere (the CLI) shows within half a minute. */
const IDLE_MS = 30_000;
/** The samples kept for the time left: about the last minute. */
const KEPT_SAMPLES = 60;

export type MoveRead = { state: 'loading' } | { state: 'ready'; move: MoveView | null };

export type MoveActionKind = 'stop' | 'resume' | 'cancel';

/** An action of the owner on the move; a refused one keeps core's code and fixed text. */
export type MoveAction =
  { state: 'idle' } | { state: 'busy'; what: MoveActionKind } | { state: 'failed'; code: string; message: string };

function refusalOf(error: unknown): Extract<MoveAction, { state: 'failed' }> {
  if (error instanceof ApiError) return { state: 'failed', code: error.code, message: error.message };
  const message = error instanceof Error ? error.message : 'The move could not be reached.';
  return { state: 'failed', code: 'UNKNOWN', message };
}

/** Asks core for one action on the move. */
function send(core: CoreClient, siteId: string, move: string, what: MoveActionKind): Promise<unknown> {
  if (what === 'stop') return core.stopStorageMove(siteId, move);
  if (what === 'resume') return core.resumeStorageMove(siteId, move);
  return core.cancelStorageMove(siteId, move);
}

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

  // Cancel names the move the owner confirmed: it is sent for that move only, never for one read since.
  const cancel = (confirmed: string) => void act('cancel', confirmed);
  const run = { stop: () => void act('stop'), resume: () => void act('resume'), cancel };
  return { read, samples, action, refresh, ...run };
}

interface ActionParts {
  last: { current: MoveView | null | undefined };
  setAction: (action: MoveAction) => void;
  invalidate: () => void;
  refresh: () => Promise<void>;
}

/**
 * Stop, Resume and Cancel. One at a time: a lock taken at the click (before React draws the button busy) and held
 * until the move was read again, so a second click while the first one settles sends nothing. `confirmed`: the
 * move the owner confirmed the action for; when the move shown is another one by now, nothing is sent.
 */
function useMoveAction(core: CoreClient, siteId: string, { last, setAction, invalidate, refresh }: ActionParts) {
  const locked = useRef(false);
  return useCallback(
    async (what: MoveActionKind, confirmed?: string) => {
      const move = last.current;
      if (!move || locked.current) return;
      if (confirmed !== undefined && confirmed !== move.id) return;
      locked.current = true;
      setAction({ state: 'busy', what });
      invalidate();
      let outcome: MoveAction = { state: 'idle' };
      try {
        await send(core, siteId, move.id, what);
      } catch (error) {
        outcome = refusalOf(error);
      }
      await refresh();
      setAction(outcome);
      locked.current = false;
    },
    [core, invalidate, last, refresh, setAction, siteId],
  );
}

export type StorageMoveRun = ReturnType<typeof useStorageMove>;
