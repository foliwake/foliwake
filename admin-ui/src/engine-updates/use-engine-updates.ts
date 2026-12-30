// What the server knows of newer engines. It is read again every hour and when the account menu opens: the server may
// have been updated, or have learned of a release, under an open dashboard. Nobody asked for these readings, so they go
// past AdminApi: a refusal takes the news away and never leaves the screen, and any other failure changes nothing.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { EngineUpdatesView } from '../api/types';

const EVERY_MS = 60 * 60 * 1000;

const isText = (value: unknown): boolean => typeof value === 'string';

/** A proxy may answer in place of the server: the parts that the screen shows must be there. */
function isView(value: Partial<EngineUpdatesView> | null): value is EngineUpdatesView {
  if (!isText(value?.status?.state)) return false;
  const { notice } = value as EngineUpdatesView;
  if (notice === null) return true;
  const { newest, advice } = notice ?? {};
  const hasCommand = advice && (!('command' in advice) || isText(advice.command));
  return [newest?.number, newest?.date, newest?.notes, advice?.kind].every(isText) && Boolean(hasCommand);
}

/** Null: not for this account. The status decides that, whatever comes after it. */
async function read(): Promise<EngineUpdatesView | null> {
  const response = await fetch('/api/engine-updates', { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401 || response.status === 403) return null;
  const view = (await response.json()) as EngineUpdatesView;
  if (!response.ok || !isView(view)) throw new Error('No usable answer about newer engines.');
  return view;
}

export function useEngineUpdates() {
  const [view, setView] = useState<EngineUpdatesView | null>(null);
  const asked = useRef(0);
  const shown = useRef(0);
  const reload = useCallback(() => {
    const turn = ++asked.current;
    const show = (next: EngineUpdatesView | null) => {
      if (turn < shown.current) return; // a later reading was faster
      shown.current = turn;
      setView(next);
    };
    read().then(show, () => {});
  }, []);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { view, reload };
}
