// Self-refresh of the path screens (Pages, Overview) without «Reload» (design 2026-11-13 §6): the
// cheap pending check (GET …/pending) every 60 s while the tab is visible, again on return to the tab after more than
// 30 s, and on demand («Check now»). Its `refs` (preview, live, selected snapshots) tell the screen
// when to read the full release view again. A failed read keeps the previous answer and backs off
// ×2 up to 10 min; a rate-limited source's retryAfter is respected. Nothing runs while the tab is hidden.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PendingView } from '../../api/types';
import { useApp } from '../../app-context';

import { RETURN_AFTER_MS, nextDelay, sameRefs } from './path-state';

export { POLL_MS } from './path-state';

export interface PendingState {
  data: PendingView | null;
  /** The last read failed (the previous answer stays in `data`). */
  error: string | null;
  /** A check is in flight. */
  checking: boolean;
  /** When `data` was read (client time). */
  readAt: number | null;
  check: (force?: boolean) => Promise<void>;
}

/**
 * `onTick` runs after every check (success or failure) with whether the refs moved since the
 * previous successful one (never on the first): the screen re-reads what it needs then.
 */
export function usePending(siteId: string, enabled: boolean, onTick: (moved: boolean) => void): PendingState {
  const { api } = useApp();
  const [data, setData] = useState<PendingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [readAt, setReadAt] = useState<number | null>(null);
  const tick = useRef(onTick);
  tick.current = onTick;
  const state = useRef({ refs: null as PendingView['refs'] | null, failures: 0, retryAfter: 0, last: 0, timer: undefined as number | undefined, inflight: null as Promise<void> | null, alive: true, epoch: 0, hidden: false });
  const runRef = useRef<(force: boolean) => Promise<void>>(() => Promise.resolve());

  const schedule = useCallback((delay: number) => {
    const s = state.current;
    window.clearTimeout(s.timer);
    s.timer = undefined;
    if (!s.alive || s.hidden || document.visibilityState !== 'visible') return;
    s.timer = window.setTimeout(() => void runRef.current(false), delay);
  }, []);

  const run = useCallback(
    (force: boolean): Promise<void> => {
      const s = state.current;
      if (s.inflight) return s.inflight;
      const epoch = s.epoch;
      const current = () => s.alive && s.epoch === epoch;
      setChecking(true);
      const work = api
        .pending(siteId, force)
        .then(
          (answer) => {
            if (!current()) return;
            const moved = s.refs !== null && !sameRefs(s.refs, answer.refs);
            s.refs = answer.refs;
            s.failures = 0;
            s.retryAfter = Math.max(0, ...answer.sources.map((x) => x.retryAfterMs ?? 0));
            setData(answer);
            setError(null);
            setReadAt(Date.now());
            tick.current(moved);
          },
          (e: unknown) => {
            if (!current()) return;
            s.failures += 1;
            setError(e instanceof Error ? e.message : 'The pending edits could not be read.');
            tick.current(false);
          },
        )
        .finally(() => {
          if (!current()) return;
          s.inflight = null;
          s.last = Date.now();
          {
            setChecking(false);
            schedule(nextDelay(s.failures, s.retryAfter));
          }
        });
      s.inflight = work;
      return work;
    },
    [api, siteId, schedule],
  );
  runRef.current = run;

  useEffect(() => {
    const s = state.current;
    s.alive = true;
    s.refs = null;
    s.failures = 0;
    setData(null);
    setError(null);
    setReadAt(null);
    if (!enabled) return;
    void run(false);
    const onVisible = () => {
      if (s.hidden || document.visibilityState !== 'visible') {
        window.clearTimeout(s.timer);
        s.timer = undefined;
        return;
      }
      const since = Date.now() - s.last;
      if (since > RETURN_AFTER_MS && Date.now() - s.last >= s.retryAfter) void run(false);
      else if (s.timer === undefined && !s.inflight) schedule(Math.max(0, nextDelay(s.failures, s.retryAfter) - since));
    };
    // Leaving the page (navigation, reload, bfcache): no further timer fires a request against a
    // server that may already be gone; a page restored from the bfcache checks again on `pageshow`.
    const onHide = () => {
      window.clearTimeout(s.timer);
      s.timer = undefined;
      s.hidden = true;
    };
    const onShow = () => {
      s.hidden = false;
      onVisible();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      s.alive = false;
      s.epoch += 1;
      window.clearTimeout(s.timer);
      s.timer = undefined;
      s.inflight = null;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, [enabled, run, schedule]);

  const check = useCallback((force = true) => run(force), [run]);
  return { data, error, checking, readAt, check };
}
