// The shared parts of a site: the pages its chrome uses as every page's header or footer
// (release-formats site-chrome.ts), as the release view finds them (src/admin/release-chrome.ts). Such
// a page has no address of its own, so it is reviewed on a page that shows it: the home page when it
// does, else the first one by path.
import {
  CHROME_SLOTS,
  type ChromeSlot,
  type SiteChrome,
  fragmentPaths,
  pageChromePaths,
} from '@foliwake/release-formats/site-chrome';

import type { Side, SideEntry } from './release-sides.js';

export interface SharedPart {
  slot: ChromeSlot;
  /** A preview page that shows it; null when none does. */
  host: string | null;
}

type Entries = Record<string, { metadata: { fields: SideEntry['fields'] } }>;
type Draft = { slot: ChromeSlot | null; host: string | null };

function byPath(side: Side | null): Entries {
  const out: Entries = {};
  for (const entry of side?.entries.values() ?? []) out[entry.path] = { metadata: { fields: entry.fields } };
  return out;
}

const betterHost = (candidate: string, known: string | null): boolean =>
  known === null || (known !== '/' && (candidate === '/' || candidate < known));

/** Each page of `entries` that is no part itself names the parts it shows; preview pages host them. */
function notePages(chrome: SiteChrome, entries: Entries, parts: Map<string, Draft>, hosts: boolean): void {
  for (const [path, { metadata }] of Object.entries(entries)) {
    if (parts.has(path)) continue;
    const shown = pageChromePaths(chrome, metadata.fields);
    for (const slot of CHROME_SLOTS) {
      const part = shown[slot] === undefined ? undefined : parts.get(shown[slot]);
      if (!part) continue;
      if (!part.slot) part.slot = slot;
      if (hosts && betterHost(path, part.host)) part.host = path;
    }
  }
}

/** Fragment path → its slot and the page it is reviewed on. None without chrome or a preview. */
export function sharedParts(
  chrome: SiteChrome | null,
  preview: Side | null,
  live: Side | null,
): Map<string, SharedPart> {
  const drafts = new Map<string, Draft>();
  if (!chrome || !preview) return new Map();
  const sides = [byPath(preview), byPath(live)];
  const byDefault = (path: string) => CHROME_SLOTS.find((slot) => chrome[slot] === path) ?? null;
  for (const entries of sides) {
    for (const path of fragmentPaths(chrome, entries)) drafts.set(path, { slot: byDefault(path), host: null });
  }
  notePages(chrome, sides[0], drafts, true);
  notePages(chrome, sides[1], drafts, false);
  const parts = new Map<string, SharedPart>();
  for (const [path, { slot, host }] of drafts) parts.set(path, { slot: slot ?? 'header', host });
  return parts;
}
