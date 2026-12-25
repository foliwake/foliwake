// The open screen, from the hash of the address. Every change of it, by Back, a link or the dashboard itself, asks the
// leave guard first when a screen holds unsaved work.
import { useCallback, useEffect, useRef, useState } from 'react';

import { type Route, parseRoute } from '../routes';
import { leaveGuard } from './leave-guard';

/** Parses the hash; an older or incomplete hash is replaced in the address bar (no new history entry). */
export function readRoute(hash: string): Route {
  const { route, canonical } = parseRoute(hash);
  if (canonical && hash) window.history.replaceState(null, '', canonical);
  return route;
}

export type Navigate = (hash: string, options?: { replace?: boolean }) => void;

export function useRoute() {
  const [route, setRoute] = useState<Route>(() => readRoute(window.location.hash));
  /** The hash of the screen that is shown: where a refused way out goes back to. */
  const shown = useRef(window.location.hash);

  const show = useCallback(() => {
    setRoute(readRoute(window.location.hash));
    shown.current = window.location.hash;
  }, []);

  useEffect(() => {
    const onHash = () => {
      const wanted = window.location.hash;
      if (!leaveGuard.isHeld || wanted === shown.current) return show();
      // The browser has moved already: the address of the held screen comes back until the question is answered.
      window.history.pushState(null, '', shown.current);
      leaveGuard.leave(() => {
        window.history.replaceState(null, '', wanted);
        show();
      });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [show]);

  const navigate = useCallback<Navigate>(
    (hash, options) => {
      if (options?.replace) {
        window.history.replaceState(null, '', hash);
        show();
      } else if (window.location.hash === hash) show();
      else window.location.hash = hash;
    },
    [show],
  );
  return { route, navigate, show };
}
