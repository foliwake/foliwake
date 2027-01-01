// Whether live has anything to show. A site has a live version from the day it is made, but the first one is empty:
// until pages are published, and after the site was taken offline, every address answers «not found». So no screen
// calls such a version live, or links to it. Pure: test/admin-ui/live-pages.test.js runs it in node.
import type { ReleaseView } from '../../api/types';

type View = Extract<ReleaseView, { available: true }>;
type LiveOf = { live: Pick<NonNullable<View['live']>, 'pages'> | null } | null;

/** Pages that live serves now; 0 when nothing is live. */
export const livePagesOf = (view: LiveOf): number => view?.live?.pages ?? 0;

/** The live address as a link; null while it would answer «not found». */
export function liveAddress(view: Pick<View, 'live' | 'links'> | null): string | null {
  const base = view?.links.live.base ?? null;
  return base !== null && livePagesOf(view) > 0 ? `${base}/` : null;
}

/** «Nothing is live yet» on a new site (its first version is the empty one), «Nothing is live now» after it was. */
export const nothingLiveText = (generation: number | null): string =>
  generation === null || generation <= 1 ? 'Nothing is live yet' : 'Nothing is live now';
