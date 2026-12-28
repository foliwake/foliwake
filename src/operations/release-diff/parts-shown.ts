// The header and footer pages of one channel, and how many of its pages name each: the site's own by its code, others
// by a page's `header` or `footer` field. A name is no proof that the part is shown: the release may have no page at
// that address, and the rules or an emergency restriction of the origin may close it.
import {
  CHROME_SLOTS,
  type ChromeSlot,
  type SiteChrome,
  fragmentPaths,
  pageChromePaths,
} from '@foliwake/release-formats/site-chrome';

import type { ContentReleaseRecord } from '../../publish/records.js';

export interface PartShown {
  slots: ChromeSlot[];
  /** The pages of the channel that name it. */
  pages: number;
  /** The release has a page at this address; without one no page shows the part. */
  present: boolean;
}

/** Path of a header or footer → for which slots and how often it is named. */
export type PartsShown = ReadonlyMap<string, PartShown>;

const slotsAt = (paths: SiteChrome, path: string): ChromeSlot[] => CHROME_SLOTS.filter((slot) => paths[slot] === path);

function noteShown(parts: Map<string, PartShown>, paths: SiteChrome): void {
  for (const path of new Set(Object.values(paths))) {
    const part = parts.get(path);
    if (part === undefined) continue;
    const slots = new Set([...part.slots, ...slotsAt(paths, path)]);
    parts.set(path, { ...part, slots: CHROME_SLOTS.filter((slot) => slots.has(slot)), pages: part.pages + 1 });
  }
}

export function partsShown(chrome: SiteChrome | null, { entries }: Pick<ContentReleaseRecord, 'entries'>): PartsShown {
  const parts = new Map<string, PartShown>();
  if (chrome === null) return parts;
  for (const path of fragmentPaths(chrome, entries))
    parts.set(path, { slots: slotsAt(chrome, path), pages: 0, present: Object.hasOwn(entries, path) });
  for (const [path, { metadata }] of Object.entries(entries)) {
    if (!parts.has(path)) noteShown(parts, pageChromePaths(chrome, metadata.fields));
  }
  return parts;
}
