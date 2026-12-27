// Where a picture stands, in words: what the live site and the preview show of it, what a new version will reach, and
// what is left to do until visitors see it.
import type { ChannelUses, MediaUses, UsedOnPage, UsingPage } from '../../api/media-types';

export const NOWHERE = 'No page of the live site or the preview shows it.';

/** Told beside every answer. */
export const NOT_KNOWN = 'Not known here: pages that were never previewed, and drafts on a computer.';

const countOf = (pages: number): string => (pages === 1 ? '1 page' : `${pages} pages`);

/** "3 pages, version 2"; with more than one version, how many pages show each. */
export function channelText(channel: ChannelUses | null, none: string): string {
  if (channel === null) return none;
  if (channel.pages === 0) return 'on no page';
  const pages = countOf(channel.pages);
  const [only, ...others] = channel.versions;
  if (others.length === 0) return `${pages}, version ${only!.n}`;
  return `${pages}: ${channel.versions.map(({ n, pages: count }) => `version ${n} on ${count}`).join(', ')}`;
}

/** Whether some page of the channel shows an earlier version than the current one. */
export const isBehind = (channel: ChannelUses | null, current: number): boolean =>
  (channel?.versions ?? []).some(({ n }) => n < current);

export const showsEarlier = (used: UsedOnPage, current: number): boolean => used.versions.some((n) => n < current);

export interface NextStep {
  /** What shows an earlier version still. */
  state: string;
  todo: string;
}

/** The step that is left while some page shows an earlier version; null when none does. */
export function nextStep({ live, preview }: Pick<MediaUses, 'live' | 'preview'>, current: number): NextStep | null {
  const places = [
    ...(isBehind(live, current) ? ['live site'] : []),
    ...(isBehind(preview, current) ? ['preview'] : []),
  ];
  if (places.length === 0) return null;
  const verb = places.length === 1 ? 'has' : 'have';
  const state = `Version ${current} is the current one in the catalog. The ${places.join(' and the ')} still ${verb} an earlier one.`;
  return { state, todo: 'Preview and publish the pages that use it.' };
}

const are = (pages: number): string => (pages === 1 ? 'is' : 'are');
const show = (pages: number): string => (pages === 1 ? 'shows' : 'show');
const them = (pages: number): string => (pages === 1 ? 'it' : 'them');

/** Pages a new preview does not build again: said wherever pages are asked to be previewed. */
export function goneText(gone: number): string | null {
  if (gone === 0) return null;
  return `${countOf(gone)} ${are(gone)} no longer in ${gone === 1 ? 'its' : 'their'} source: a new preview does not change ${them(gone)}.`;
}

/** The pages of the live site that show it, and do not in the preview. */
const onlyLive = (pages: number): string | null =>
  pages === 0 ? null : `${countOf(pages)} ${show(pages)} it on the live site only, not in the preview.`;

const PARTS = { header: 'Header of other pages', footer: 'Footer of other pages' } as const;

/** Whether a page is a header or footer in a channel that shows the picture. */
const isPartWhereShown = ({ live, preview }: UsingPage): boolean => Boolean(live?.shared ?? preview?.shared);

/** The title of a page is that of the preview when it has the page: one that only the live site shows is its path. */
export function pageLabel({ title, path, live, preview }: UsingPage): string {
  const own = preview === null ? null : title;
  return own ?? (preview ?? live)?.path ?? path;
}

/** What a page is called: as the channels have it that show the picture, and once only when they agree. */
export function pageNames({ live, preview }: Pick<UsingPage, 'live' | 'preview'>): string[] {
  const isOne = live === null || preview === null || (live.path === preview.path && live.shared === preview.shared);
  const used = preview ?? live;
  if (isOne) return used === null ? [] : [used.shared ? PARTS[used.shared] : used.path];
  const nameOf = ({ path, shared }: UsedOnPage) => (shared ? `${PARTS[shared]} (${path})` : path);
  return [`Live: ${nameOf(live)}`, `Preview: ${nameOf(preview)}`];
}

/** Where the pages stand that a new version is made for, said before it is made. */
export function reachText({ preview, sources, pages, total }: MediaUses): string {
  if (total === 0) return NOWHERE;
  const { has, gone, unknown } = sources;
  const next = has + unknown;
  const isTold = unknown === 0;
  const texts = [
    next > 0 && isTold
      ? `${countOf(next)} in the preview ${show(next)} it and ${are(next)} still in the source.`
      : null,
    next > 0 && !isTold ? `${countOf(next)} in the preview ${show(next)} it.` : null,
    next > 0 ? `Preview and publish ${them(next)} to change the picture there.` : null,
    goneText(gone),
    onlyLive(total - (preview?.pages ?? 0)),
    pages.some(isPartWhereShown) ? 'A header or footer is among them: other pages show it.' : null,
  ];
  return texts.filter((text) => text !== null).join(' ');
}

/** Said before a picture is put in the trash. */
export function trashText({ total }: Pick<MediaUses, 'total'>): string {
  if (total === 0) return `${NOWHERE} ${NOT_KNOWN}`;
  const first = `${countOf(total)} ${show(total)} it, so it cannot go to the trash now.`;
  return `${first} Take it off ${total === 1 ? 'that page' : 'those pages'}, then preview and publish.`;
}
