// How Pages notices a preview or publication made elsewhere (a terminal, another tab, CI): every few seconds, while the
// tab is visible, one small request asks where the preview and live of the site are. Only when that is not what the
// screen shows, the release view and the site are read again. A look that failed, or whose reading again did, is
// repeated after a longer pause (use-polling.ts).
import { useCallback, useRef } from 'react';

import type { ReleaseView } from '../../api/types';
import { useApp } from '../../app-context';
import { usePolling } from '../storage/run/use-polling';
import { type Shown, isBehind } from './site-refs';

const LOOK_MS = 4_000;
/** A look without an answer after so long is given up. */
const DEADLINE_MS = 15_000;

interface Screen {
  shown: Shown;
  isLoading: boolean;
  reread: () => Promise<ReleaseView | null>;
}

export function useSiteRefs(siteId: string, isEnabled: boolean, screen: Screen) {
  const { api, refreshInPlace } = useApp();
  const latest = useRef(screen);
  latest.current = screen;
  const look = useCallback(async () => {
    if (!isEnabled) return true;
    const refs = await api.refs(siteId, AbortSignal.timeout(DEADLINE_MS)).catch(() => null);
    if (refs === null) return false;
    const { shown, isLoading, reread } = latest.current;
    if (isLoading || !isBehind(shown, refs)) return true;
    void refreshInPlace(siteId).catch(() => false);
    return !isBehind({ release: await reread(), newer: null }, refs);
  }, [api, siteId, isEnabled, refreshInPlace]);
  usePolling(look, LOOK_MS);
}
