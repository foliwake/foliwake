// Where a picture stands, in words: what the live site and the preview show of it, what a new version will reach, and
// what is left to do until visitors see it.
import type { ChannelUses, MediaUses, UsedOnPage } from '../../api/media-types';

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
  /** What shows the earlier version still. */
  state: string;
  todo: string;
}

/** What is left to do until every page shows the current version; null when they do. */
export function nextStep({ live, preview }: Pick<MediaUses, 'live' | 'preview'>, current: number): NextStep | null {
  if (isBehind(preview, current)) {
    const state = `Version ${current} is in the catalog, not on every page yet.`;
    return { state, todo: 'Preview the pages again, then publish them.' };
  }
  if (!isBehind(live, current)) return null;
  if (preview?.versions.some(({ n }) => n === current)) {
    return { state: `The preview shows version ${current}.`, todo: 'The live site shows it after you publish.' };
  }
  return {
    state: 'The live site shows an earlier version.',
    todo: 'It changes when its pages are previewed and published.',
  };
}

const verb = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** What a new version will reach, said before it is made. */
export function reachText({ live, preview, pages, total }: MediaUses): string {
  if (total === 0) return NOWHERE;
  const reached = preview === null ? (live?.pages ?? 0) : preview.pages;
  const left = total - reached;
  const parts: string[] = [];
  if (reached > 0) {
    const they = verb(reached, 'It changes', 'They change');
    parts.push(`It stands on ${countOf(reached)}. ${they} when you preview and publish.`);
  }
  if (left > 0) {
    const who =
      reached > 0 ? `${left} more, only on the live site,` : `It stands on ${countOf(left)} of the live site only:`;
    const keeps = reached > 0 ? verb(left, 'keeps its version', 'keep their version') : 'the version there stays';
    parts.push(`${who} ${keeps} until the preview shows the picture there too.`);
  }
  if (pages.some(({ shared }) => shared !== null)) parts.push('A header or footer is among them: other pages show it.');
  return parts.join(' ');
}
