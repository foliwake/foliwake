// What the dashboard says about live, from the one number the server gives: how many pages of their own live has. A
// site has a live version from the day it is made, but that one is empty. Until pages are published, and after the
// site was taken offline, every address answers «not found»: no screen calls such a version live, or links to it.
// Null: the number is not known, and then nothing is said about it.
// Pure: test/admin-ui/live-pages.test.js runs it in node.
import type { ReleaseView } from '../../api/types';

type View = Extract<ReleaseView, { available: true }>;
type LiveOf = { live: Pick<NonNullable<View['live']>, 'pages'> | null } | null;

/** Pages that live serves now. */
export const livePagesOf = (view: LiveOf): number | null => (view?.live ? view.live.pages : view && 0);

/** The live address as a link; null while it would answer «not found». */
export function liveAddress(view: Pick<View, 'live' | 'links'> | null): string | null {
  const base = view?.links.live.base ?? null;
  return base !== null && livePagesOf(view) !== 0 ? `${base}/` : null;
}

/** «Nothing is live yet» on a new site (its first version is the empty one), «Nothing is live now» later. */
export const nothingLiveText = (generation: number | null): string =>
  generation === null || generation <= 1 ? 'Nothing is live yet' : 'Nothing is live now';

/** Said beside a version whose pages could not be counted. */
export const UNCOUNTED = 'How many pages it has is not known.';
