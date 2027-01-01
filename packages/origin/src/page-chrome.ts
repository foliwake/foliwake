// The site chrome of a composed page (release-formats site-chrome.ts): the bodies of its header and footer
// fragment pages, read from the SAME content release as the page, so preview shows the preview release's
// fragments, live the live release's and a pinned release its own. A fragment the release does not have,
// or one closed to the public, gives no landmark.
import type { ContentEntry, SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { imagePriorityRanges } from '@foliwake/release-formats/media-urls';
import type { ShellRecord } from '@foliwake/release-formats/shell';
import {
  type ChromeHtml,
  type ChromeSlot,
  type SiteChrome,
  pageChromePaths,
  readPageChrome,
} from '@foliwake/release-formats/site-chrome';
import { fragmentIsShown } from './access.js';
import type { HandlerState } from './handler-state.js';

type PageEntries = Readonly<Record<string, ContentEntry>>;

/** The chrome of one page: the landmark HTML and the fragment entries it came from, by slot. */
export interface PageChrome {
  html: ChromeHtml | null;
  fragments: Partial<Record<ChromeSlot, ContentEntry>>;
}

export const NO_CHROME: PageChrome = Object.freeze({ html: null, fragments: Object.freeze({}) });

/** What composing a page's chrome needs: its shell and entry, and the release they come from. */
export interface ChromeSource {
  shell: ShellRecord;
  entry: ContentEntry;
  entries: PageEntries;
  siteRef: SiteRefRecord;
}

/** The slots of the page whose fragment may be shown, with their paths. */
async function shownPaths(state: HandlerState, source: ChromeSource): Promise<SiteChrome> {
  const paths = pageChromePaths(source.shell.chrome, source.entry.metadata.fields);
  const shown: SiteChrome = {};
  for (const [slot, path] of Object.entries(paths) as [ChromeSlot, string][]) {
    if (await fragmentIsShown(state, path, source.siteRef)) shown[slot] = path;
  }
  return shown;
}

/**
 * The chrome of a page, its fragment bodies read by `readFragment` (the channel's body as the page's
 * own is read). NO_CHROME for a shell without `chrome`, so such a page composes as it always did.
 */
export async function pageChromeOf(
  state: HandlerState,
  source: ChromeSource,
  readFragment: (fragment: ContentEntry) => Promise<Buffer>,
): Promise<PageChrome> {
  if (!source.shell.chrome) return NO_CHROME;
  const fragments: PageChrome['fragments'] = {};
  const find = (path: string) => (Object.hasOwn(source.entries, path) ? source.entries[path] : null);
  const read = async (fragment: ContentEntry, slot: ChromeSlot) => {
    fragments[slot] = fragment;
    return (await readFragment(fragment)).toString('utf8');
  };
  const html = await readPageChrome(await shownPaths(state, source), find, read);
  return { html, fragments };
}

/** Reject a validator from before priority was stripped only when a shown fragment loses a hint. */
export function chromePriorityAdded({ html }: PageChrome): Record<string, unknown> {
  if (!html) return {};
  const changed = Object.values(html).some((body) => imagePriorityRanges(body).length > 0);
  return changed ? { imagePriority: 'main' } : {};
}

/** The part of a page's ETag the chrome adds: each fragment's identity and body; nothing without one. */
export function chromeValidator({ fragments }: PageChrome): Record<string, unknown> {
  const slots = Object.entries(fragments) as [ChromeSlot, ContentEntry][];
  if (slots.length === 0) return {};
  const chrome = Object.fromEntries(
    slots.map(([slot, entry]) => [slot, { page_id: entry.page_id, body: entry.body, media: entry.media }]),
  );
  return { chrome };
}

/** The fragment entries of a page's chrome, in slot order. */
export function fragmentEntries({ fragments }: PageChrome): ContentEntry[] {
  return Object.values(fragments).filter((entry): entry is ContentEntry => entry !== undefined);
}
