// One change a dialog or form makes, by the state machine of change-run.ts, and the hold on the way out while its
// outcome is open. Another change can be made only when the last one is known to be saved or not saved.
import { useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { ChangePayloads, ChangeProcedure, MediaItem } from '../../api/media-types';
import { useHold } from '../../shell/leave-guard';
import { type ChangeCalls, ChangeRun, type ChangeState } from './change-run';
import { newRequestId } from './request-id';

const SENDING =
  'A change was sent and can no longer be stopped. If you leave now, look at the picture again to see what became of it.';
const UNKNOWN =
  'It is not known yet whether a change was saved. If you leave now, look at the picture again before you repeat it.';
const HOLDS: Partial<Record<ChangeState['kind'], string>> = { sending: SENDING, unknown: UNKNOWN };

export const callsOf = (core: CoreClient, site: string): ChangeCalls => ({
  send: (procedure, input) => core.changeMedia(procedure, input),
  ask: (request) => core.mediaRequest(site, request),
  read: (item) => core.mediaItem(site, item),
});

export interface Changing {
  state: ChangeState;
  /** The bytes or the change are on their way. */
  isRunning: boolean;
  /** It was sent, and its outcome is not known. */
  isSent: boolean;
  /** Its outcome is not known: nothing else may be sent in its place. */
  isOpen: boolean;
  /** Makes a change and runs it; `store` brings its bytes first. Does nothing while the last one is open. */
  start<P extends ChangeProcedure>(procedure: P, payload: ChangePayloads[P], store?: ChangeCalls['store']): void;
  /** Sends the very same request again. */
  again(): void;
  /** Stops a change that was not sent yet; false when it is too late. */
  stop(): boolean;
  /** Forgets a refusal, as what it was about is typed anew. */
  clear(): void;
  /** Leaves through the hold of this change: `proceed` runs when nothing is open, or the person says so. */
  leave(proceed: () => void): void;
}

const READY: ChangeState = { kind: 'ready' };

export function useChange(core: CoreClient, site: string, onSaved: (item: MediaItem | null) => void): Changing {
  const [state, setState] = useState<ChangeState>(READY);
  const run = useRef<ChangeRun | null>(null);
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const { leave } = useHold(HOLDS[state.kind] ?? null);
  // Whatever closes the dialog or form: a change that was not sent yet is not sent any more.
  useEffect(() => () => void run.current?.stop(), []);

  const calls = useMemo(() => {
    const go = async (made: ChangeRun) => {
      const end = await made.run();
      if (end.kind === 'saved') saved.current(end.item);
    };
    const isOpen = () => ['storing', 'sending', 'unknown'].includes(run.current?.state.kind ?? 'ready');
    const start: Changing['start'] = (procedure, payload, store) => {
      if (isOpen()) return;
      const change = { site, request: newRequestId(), procedure, payload };
      run.current = new ChangeRun(change, { ...callsOf(core, site), ...(store ? { store } : {}) }, setState);
      void go(run.current);
    };
    const again = () => void (run.current && go(run.current));
    const stop = () => run.current?.stop() ?? true;
    const clear = () => {
      if (!isOpen()) setState(READY);
    };
    return { start, again, stop, clear };
  }, [core, site]);

  const isRunning = state.kind === 'storing' || state.kind === 'sending';
  const isSent = state.kind === 'sending' || state.kind === 'unknown';
  return { state, isRunning, isSent, isOpen: isRunning || isSent, leave, ...calls };
}
