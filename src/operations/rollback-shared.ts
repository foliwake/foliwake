// The shared parts of a rollback (release-formats site-chrome.ts): a page used as every page's header or
// footer is not a page of its own, so changing it changes every page that shows it. A rollback reads the
// chrome of both sides (live now and the target), because either side's code decides which pages are
// fragments. Pure: rollback-changes.ts reads the records, this only looks at them.
import {
  CHROME_SLOTS,
  type ChromeSlot,
  type SiteChrome,
  fragmentPaths,
  pageChromePaths,
} from '@foliwake/release-formats/site-chrome';

type PageFields = Readonly<Record<string, unknown>> | undefined;
type Entries = Readonly<Record<string, { metadata?: { fields?: PageFields } }>>;

/** One side of a rollback: its code's chrome (null: none) and its entries by path. */
export interface ChromeSide {
  chrome: SiteChrome | null;
  entries: Entries;
}

function usedIn(side: ChromeSide, slot: ChromeSlot, path: string): boolean {
  const { chrome, entries } = side;
  if (!chrome) return false;
  if (chrome[slot] === path) return true;
  return Object.values(entries).some((entry) => pageChromePaths(chrome, entry.metadata?.fields)[slot] === path);
}

/** The slot `path` fills on one side; null when it is an ordinary page there. */
function slotOn(side: ChromeSide, path: string): ChromeSlot | null {
  if (!fragmentPaths(side.chrome, side.entries).has(path)) return null;
  return CHROME_SLOTS.find((slot) => usedIn(side, slot, path)) ?? 'header';
}

/** The slot a page fills on either side, at any of its addresses; null: an ordinary page on both. */
export function sharedSlot(sides: readonly ChromeSide[], paths: readonly string[]): ChromeSlot | null {
  for (const side of sides) {
    for (const path of paths) {
      const slot = slotOn(side, path);
      if (slot) return slot;
    }
  }
  return null;
}

/** The pages of a side that are pages of their own: fragments are left out (they have no address). */
export function ordinaryPages(side: ChromeSide): number {
  const fragments = fragmentPaths(side.chrome, side.entries);
  return Object.keys(side.entries).filter((path) => !fragments.has(path)).length;
}
