// What an open screen makes of the answer «where are the preview and live of this site now» (use-site-refs.ts): whether
// that differs from what it shows, and whether a later preview may take the place of the one on the screen.
// Pure: test/admin-ui/site-refs.test.js runs it in node.
import type { ReleaseView, SiteRefs } from '../../api/types';

/** What a screen was read from; what it does not show is left out. */
export type ShownRefs = Partial<Pick<SiteRefs, 'selected'> & NonNullable<SiteRefs['refs']>>;

/** What the release view was read from; null: it could not be read, and is read again. */
export function refsOf(release: ReleaseView | null): ShownRefs | null {
  if (!release?.available) return null;
  const { preview, live, selections } = release;
  const selected = Object.fromEntries(Object.entries(selections).map(([source, { snapshot }]) => [source, snapshot]));
  return { preview: preview?.release ?? null, live: live?.release ?? null, selected };
}

const snapshotsText = (selected: SiteRefs['selected']): string => JSON.stringify(Object.entries(selected).sort());

/** An answer as one text: equal for two that say the same. */
export const refsText = ({ refs, selected }: SiteRefs): string =>
  JSON.stringify([refs && [refs.preview, refs.live], snapshotsText(selected)]);

/** Whether the site has another preview, live version or snapshot than what is `shown`. What is not known has not. */
export function hasMoved(shown: ShownRefs, { refs, selected }: SiteRefs): boolean {
  const isOther = (name: 'preview' | 'live') =>
    refs !== null && shown[name] !== undefined && shown[name] !== refs[name];
  const isFetched = shown.selected !== undefined && snapshotsText(shown.selected) !== snapshotsText(selected);
  return isOther('preview') || isOther('live') || isFetched;
}

const previewOf = (view: ReleaseView | null): string | null => refsOf(view)?.preview ?? null;

/** Whether `newest` has another preview than the one on screen; a screen or a site without any has nothing to lose. */
export function isNewer(shown: ReleaseView | null, newest: ReleaseView | null): boolean {
  const [before, now] = [previewOf(shown), previewOf(newest)];
  return before !== null && now !== null && before !== now;
}

/**
 * The release view that is on the screen once `newest` was read. While a person has chosen nothing, that is the newest.
 * Once they have, a later preview waits until they ask for it: what they publish is what they looked at.
 */
export const shownAfter = (shown: ReleaseView | null, newest: ReleaseView, isChosen: boolean): ReleaseView | null =>
  isChosen && isNewer(shown, newest) ? shown : newest;
