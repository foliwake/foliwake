// The open screen, from the hash of the address. Every change of it, by Back, a link or the dashboard itself, asks the
// leave guard first when a screen holds unsaved work.
import { useCallback, useEffect, useRef, useState } from 'react';

import { type Route, parseRoute } from '../routes';
import { leaveGuard } from './leave-guard';

interface EntryState {
  /** The place of an entry in the tab's history, counted from the first one the dashboard showed. */
  entry: number;
}

const entryNow = (): number | null => (window.history.state as EntryState | null)?.entry ?? null;

/** Marks the entry the browser is at, when it is a new one: it comes after `previous`. */
function markEntry(previous: number): number {
  const known = entryNow();
  if (known !== null) return known;
  window.history.replaceState({ entry: previous + 1 } satisfies EntryState, '');
  return previous + 1;
}

/** Another hash for the entry the browser is at, which keeps its place. */
export const replaceHash = (hash: string): void => window.history.replaceState(window.history.state, '', hash);

/** Parses the hash; an older or incomplete hash is replaced in the address bar (no new history entry). */
export function readRoute(hash: string): Route {
  const { route, canonical } = parseRoute(hash);
  if (canonical && hash) replaceHash(canonical);
  return route;
}

export type Navigate = (hash: string, options?: { replace?: boolean }) => void;

export function useRoute() {
  const [route, setRoute] = useState<Route>(() => readRoute(window.location.hash));
  /** The screen that is shown: its hash, and its place in the history. */
  const shown = useRef({ hash: window.location.hash, entry: 0 });

  const show = useCallback(() => {
    setRoute(readRoute(window.location.hash));
    shown.current = { hash: window.location.hash, entry: markEntry(shown.current.entry) };
  }, []);

  useEffect(() => {
    shown.current.entry = markEntry(-1);
    const onHash = () => {
      const { hash, entry } = shown.current;
      const steps = markEntry(entry) - entry;
      const wanted = window.location.hash;
      if (!leaveGuard.isHeld || wanted === hash) return show();
      // The browser has moved already. It goes back to the held screen until the question is answered, by the steps it
      // came, so the history stays as it is.
      if (steps === 0) replaceHash(hash);
      else window.history.go(-steps);
      leaveGuard.leave(() => {
        if (steps !== 0) return window.history.go(steps);
        replaceHash(wanted);
        show();
      });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [show]);

  const navigate = useCallback<Navigate>(
    (hash, options) => {
      if (options?.replace) {
        replaceHash(hash);
        show();
      } else if (window.location.hash === hash) show();
      else window.location.hash = hash;
    },
    [show],
  );
  return { route, navigate, show };
}
