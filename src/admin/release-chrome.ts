// The shared parts of a site in the release view: the pages its chrome uses as every page's header or
// footer (release-formats site-chrome.ts). Such a page has no address of its own (preview and live
// answer 404 for it), and publishing it changes every page that shows it.
import {
  CHROME_SLOTS,
  type ChromeSlot,
  type SiteChrome,
  fragmentPaths,
  pageChromePaths,
} from '@foliwake/release-formats/site-chrome';
import { readChrome } from '../operations/shell-chrome.js';

export { readChrome };

/** A page used as a shared part: where it is shown and on how many pages. */
export interface SharedPart {
  slot: ChromeSlot;
  /** The pages that show it: on live (those a publication of it changes), else in the preview. */
  pages: number;
  /** A preview page that shows it ("how it looks on a page"): the home page when it does; null when none. */
  shownOn: string | null;
}

type PageFields = Readonly<Record<string, unknown>> | undefined;
export type Entries = Record<string, { metadata?: { fields?: PageFields } }>;
/** One side as release.ts reads it: page ID → its path and entry. */
type Side = ReadonlyMap<string, { path: string; entry: { page_id: string; metadata: unknown } }>;

const sidesByPath = new WeakMap<Side, Entries>();

/** The same object for the same side, so that what is found out about its fragments is kept with it. */
export function byPath(side: Side): Entries {
  const known = sidesByPath.get(side);
  if (known) return known;
  const entries: Entries = {};
  sidesByPath.set(side, entries);
  for (const { path, entry } of side.values())
    entries[path] = { metadata: entry.metadata as Entries[string]['metadata'] };
  return entries;
}

/** Paths of the ordinary pages that show the fragment `path` in `slot`, sorted. */
type Showing = (slot: ChromeSlot, path: string) => readonly string[];

const useKey = (slot: ChromeSlot, path: string): string => `${slot} ${path}`;

/** Who shows which fragment: one walk through the pages answers for every fragment. */
function showingIn(chrome: SiteChrome, entries: Entries): Showing {
  const fragments = fragmentPaths(chrome, entries);
  const uses = new Map<string, string[]>();
  for (const page of Object.keys(entries).sort()) {
    if (fragments.has(page)) continue;
    const shown = pageChromePaths(chrome, entries[page]?.metadata?.fields);
    for (const slot of CHROME_SLOTS) {
      const path = shown[slot];
      if (path === undefined) continue;
      const key = useKey(slot, path);
      const pages = uses.get(key) ?? [];
      pages.push(page);
      uses.set(key, pages);
    }
  }
  return (slot, path) => uses.get(useKey(slot, path)) ?? [];
}

function slotOf(chrome: SiteChrome, showing: Showing, path: string): ChromeSlot {
  const used = (slot: ChromeSlot) => chrome[slot] === path || showing(slot, path).length > 0;
  return CHROME_SLOTS.find(used) ?? 'header';
}

function partOf(chrome: SiteChrome, preview: Showing, live: Showing | null, path: string): SharedPart {
  const slot = slotOf(chrome, preview, path);
  const inPreview = preview(slot, path);
  const counted = live ? live(slot, path) : inPreview;
  const shownOn = inPreview.includes('/') ? '/' : (inPreview[0] ?? null);
  return { slot, pages: counted.length, shownOn };
}

/** Page ID → its shared part, for every page of the preview (or of live only) that the chrome uses. */
export function sharedParts(
  chrome: SiteChrome | null,
  preview: Side | null,
  live: Side | null,
): Map<string, SharedPart> {
  const parts = new Map<string, SharedPart>();
  if (!chrome || !preview) return parts;
  const previewEntries = byPath(preview);
  const liveEntries = live ? byPath(live) : null;
  const fragments = new Set([...fragmentPaths(chrome, previewEntries), ...fragmentPaths(chrome, liveEntries ?? {})]);
  const inPreview = showingIn(chrome, previewEntries);
  const onLive = liveEntries && showingIn(chrome, liveEntries);
  for (const side of [preview, live ?? new Map()]) {
    for (const { path, entry } of side.values()) {
      const pageId = entry.page_id;
      if (!pageId || parts.has(pageId) || !fragments.has(path)) continue;
      parts.set(pageId, partOf(chrome, inPreview, onLive, path));
    }
  }
  return parts;
}

/**
 * The paths a page's review links open: its own, or for a shared part the page that shows it (its own
 * address answers 404); live only when that page is live.
 */
export function reviewPaths(
  part: SharedPart | null,
  paths: { preview: string | null; live: string | null },
  livePaths: ReadonlySet<string>,
): { preview: string | null; live: string | null } {
  if (!part) return paths;
  const host = part.shownOn;
  const live = paths.live !== null && host !== null && livePaths.has(host) ? host : null;
  return { preview: paths.preview === null ? null : host, live };
}
