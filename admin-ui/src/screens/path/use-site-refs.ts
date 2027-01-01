// How an open screen notices what happened elsewhere (a terminal, another tab, a release from CI): every few seconds,
// while the tab is visible, it asks where the preview and live of the site are and which snapshots are selected
// (GET …/refs, two small reads on the server, shared by every tab). That is compared with what the screen was read
// from. Only when it differs is anything read again: the site, in place, so that what is typed on the screen stays also
// when that read fails, and what the screen shows. A read that failed is tried again with the next answer.
import { useCallback, useRef } from 'react';

import { useApp } from '../../app-context';
import { REFS_MS } from './path-state';
import { type ShownRefs, hasMoved, refsText } from './site-refs';

import { usePolling } from '@/lib/use-polling';

/** A question without an answer after so long is given up; the next one comes later. */
const DEADLINE_MS = 15_000;

interface Screen {
  /** What it was read from. Null: that failed, and is tried again; undefined: it is being read just now. */
  shown: ShownRefs | null | undefined;
  /** Reads what the screen shows again; whether that succeeded. */
  reread: () => Promise<boolean>;
}

export function useSiteRefs(siteId: string, isEnabled: boolean, screen: Screen) {
  const { api, refreshInPlace } = useApp();
  const latest = useRef(screen);
  latest.current = screen;
  /** The answer that the screen was last read again for: one that cannot agree with it is not followed for ever. */
  const followed = useRef<string | null>(null);

  const read = useCallback(async () => {
    if (!isEnabled) return true;
    const answer = await api.refs(siteId, AbortSignal.timeout(DEADLINE_MS)).catch(() => null);
    if (answer === null) return false;
    const { shown, reread } = latest.current;
    const text = refsText(answer);
    const isOld = shown === null || (shown !== undefined && hasMoved(shown, answer));
    if (isOld && followed.current !== text) {
      const isRead = await Promise.all([reread(), refreshInPlace(siteId).catch(() => false)]);
      if (!isRead.every(Boolean)) return false;
      followed.current = text;
    }
    return answer.refs !== null;
  }, [api, siteId, isEnabled, refreshInPlace]);
  usePolling(read, REFS_MS);
}
