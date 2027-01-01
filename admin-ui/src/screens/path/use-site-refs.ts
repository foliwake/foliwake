// How an open screen notices what happened elsewhere (a terminal, another tab, a release from CI): every few seconds,
// while the tab is visible, it asks where the preview and live of the site are and which snapshots are selected
// (GET …/refs, two small reads on the server, shared by every tab). Only when one of them moved is anything read again:
// the site, in place, so that what is typed on the screen stays also when that read fails, and what the screen shows.
import { useCallback, useEffect, useRef } from 'react';

import type { SiteRefs } from '../../api/types';
import { useApp } from '../../app-context';
import { REFS_MS, sameRefs } from './path-state';

import { usePolling } from '@/lib/use-polling';

/** `onMoved`, for what the screen reads besides the site, runs after each move seen while it is open. */
export function useSiteRefs(siteId: string, isEnabled: boolean, onMoved: () => unknown) {
  const { api, refreshInPlace } = useApp();
  const latest = useRef({ isOpen: true, onMoved });
  latest.current.onMoved = onMoved;
  const seen = useRef<SiteRefs | null>(null);

  const read = useCallback(async () => {
    if (!isEnabled) return true;
    const answer = await api.refs(siteId).catch(() => null);
    if (!latest.current.isOpen) return true;
    const refs = answer?.refs ?? null;
    if (refs === null) return false;
    const before = seen.current;
    seen.current = refs;
    if (before !== null && !sameRefs(before, refs)) {
      latest.current.onMoved();
      await refreshInPlace(siteId).catch(() => false);
    }
    return true;
  }, [api, siteId, isEnabled, refreshInPlace]);

  // At once too: what moves after the screen began to read is then noticed.
  useEffect(() => {
    const { current } = latest;
    current.isOpen = true;
    seen.current = null;
    void read();
    return () => {
      current.isOpen = false;
    };
  }, [read]);
  usePolling(read, REFS_MS);
}
