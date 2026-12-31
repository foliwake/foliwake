// What the server knows of newer engines. It is read again every hour and when the account menu opens: the server may
// have been updated, or have learned of a release, under an open dashboard. Nobody asked for these readings, so they go
// past AdminApi: a refusal takes the news away and never leaves the screen. Any other failure keeps the news that is
// shown; when nothing was read yet, it is said that the news cannot be read.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { EngineUpdatesView } from '../api/types';
import { isView } from './view-shape';

const EVERY_MS = 60 * 60 * 1000;

const UNREADABLE: EngineUpdatesView = { status: { state: 'unreadable' }, notice: null };

/** Null: not for this account. The status decides that, whatever comes after it. */
async function read(): Promise<EngineUpdatesView | null> {
  const response = await fetch('/api/engine-updates', { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401 || response.status === 403) return null;
  const view: unknown = await response.json();
  if (!response.ok || !isView(view)) throw new Error('No usable answer about newer engines.');
  return view;
}

/** After a failed reading. What is shown is drawn again, because a time that was "today" may not be so any more. */
function afterFailure(shown: EngineUpdatesView | null | undefined): EngineUpdatesView | null {
  if (shown === undefined) return UNREADABLE;
  return shown && { ...shown };
}

export function useEngineUpdates() {
  const [view, setView] = useState<EngineUpdatesView | null | undefined>(undefined);
  const asked = useRef(0);
  const shown = useRef(0);
  const reload = useCallback(() => {
    const turn = ++asked.current;
    const show = (next: EngineUpdatesView | null) => {
      if (turn < shown.current) return; // a later reading was faster
      shown.current = turn;
      setView(next);
    };
    read().then(show, () => setView(afterFailure));
  }, []);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { view: view ?? null, reload };
}
