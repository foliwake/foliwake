// What an open screen makes of «where are the preview and live of this site now» (use-site-refs.ts): whether it is
// behind, and whether a later preview may take the place of the one on the screen.
// Pure: test/admin-ui/site-refs.test.js runs it in node.
import type { ReleaseView, SiteRefs } from '../../api/types';

export interface Shown {
  /** The release view on the screen. */
  release: ReleaseView | null;
  /** A later preview that was read, and waits until the person asks for it; null: none. */
  newer: string | null;
}

export const UNREAD: Shown = { release: null, newer: null };

/** Whether the site has another preview or live version by now. What could not be read is behind too. */
export function isBehind({ release, newer }: Shown, refs: SiteRefs): boolean {
  if (!release?.available) return true;
  const preview = newer ?? release.preview?.release ?? null;
  const live = release.live?.release ?? null;
  return refs.preview !== preview || refs.live !== live;
}

/**
 * What is on the screen once `answer` was read: the answer, as long as a person has chosen nothing. Once they have, the
 * preview they look at stays, with its pages and what a publication of it sends; only what is live now is taken over.
 */
export function shownAfter({ release }: Shown, answer: ReleaseView, isChosen: boolean): Shown {
  const taken = { release: answer, newer: null };
  if (!isChosen || !release?.available || !answer.available) return taken;
  const { live, lastAttempt, preview } = answer;
  if (!release.preview || !preview || preview.release === release.preview.release) return taken;
  return { release: { ...release, live, lastAttempt }, newer: preview.release };
}
