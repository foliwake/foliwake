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
import { type CodeReleaseId, codeFileKey, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import type { Store } from '../store/types.js';
import { isObject } from './config-file.js';

/** A page used as a shared part: where it is shown and on how many pages. */
export interface SharedPart {
  slot: ChromeSlot;
  /** The pages that show it: on live (those a publication of it changes), else in the preview. */
  pages: number;
  /** A preview page that shows it ("how it looks on a page"): the home page when it does; null when none. */
  shownOn: string | null;
}

type PageFields = Readonly<Record<string, unknown>> | undefined;
type Entries = Record<string, { metadata?: { fields?: PageFields } }>;
/** One side as release.ts reads it: page ID → its path and entry. */
type Side = ReadonlyMap<string, { path: string; entry: { page_id: string; metadata: unknown } }>;

/** The `chrome` of a code release's shell; null without one, or when its records cannot be read. */
export async function readChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
  if (code === null) return null;
  const reader = createRawReader(store);
  const release = await reader.readCodeReleaseRecord(code as CodeReleaseId);
  if (release.status !== 'ok' || !isObject(release.value) || typeof release.value.shell !== 'string') return null;
  const shell = await reader.readRecord(codeFileKey(code as CodeReleaseId, release.value.shell));
  if (shell.status !== 'ok' || !isObject(shell.value) || !isObject(shell.value.chrome)) return null;
  return shell.value.chrome as SiteChrome;
}

function byPath(side: Side): Entries {
  const entries: Entries = {};
  for (const { path, entry } of side.values())
    entries[path] = { metadata: entry.metadata as Entries[string]['metadata'] };
  return entries;
}

/** Paths of the ordinary pages of `entries` that show `path` in `slot`, sorted. */
function showing(chrome: SiteChrome, entries: Entries, slot: ChromeSlot, path: string): string[] {
  const fragments = fragmentPaths(chrome, entries);
  const pages = Object.entries(entries).filter(([page, entry]) => {
    if (fragments.has(page)) return false;
    return pageChromePaths(chrome, entry.metadata?.fields)[slot] === path;
  });
  return pages.map(([page]) => page).sort();
}

function slotOf(chrome: SiteChrome, entries: Entries, path: string): ChromeSlot {
  const used = (slot: ChromeSlot) => chrome[slot] === path || showing(chrome, entries, slot, path).length > 0;
  return CHROME_SLOTS.find(used) ?? 'header';
}

function partOf(chrome: SiteChrome, preview: Entries, live: Entries | null, path: string): SharedPart {
  const slot = slotOf(chrome, preview, path);
  const inPreview = showing(chrome, preview, slot, path);
  const counted = live ? showing(chrome, live, slot, path) : inPreview;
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
  for (const side of [preview, live ?? new Map()]) {
    for (const { path, entry } of side.values()) {
      const pageId = entry.page_id;
      if (!pageId || parts.has(pageId) || !fragments.has(path)) continue;
      parts.set(pageId, partOf(chrome, previewEntries, liveEntries, path));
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
