// The read broker's rule for site chrome (release-formats site-chrome.ts): a full page shows the bodies of
// its header and footer fragment pages, so the broker lets a page route read a fragment's body too, when
// the fragment is one the live release gives that page and anyone may read the fragment's own route.
import { type AccessConfig, isOpenPath } from '@foliwake/release-formats/access';
import { CHROME_SLOTS, type SiteChrome, pageChromePaths } from '@foliwake/release-formats/site-chrome';
import { plainPagePath } from './route-access.js';

type PageFields = Readonly<Record<string, unknown>>;
export type BrokerPages = Record<string, { body?: unknown; metadata?: { fields?: PageFields } }>;

/** What the rule reads of the live release. */
export interface ChromeReads {
  pages: BrokerPages;
  chrome(): Promise<SiteChrome | null>;
  accessRules(): Promise<AccessConfig | null>;
}

/** The hash inside a `sha256:<hash>` digest. */
export function hashOf(digest: unknown): string | null {
  const isSha256 = typeof digest === 'string' && digest.startsWith('sha256:');
  return isSha256 ? (digest as string).slice('sha256:'.length) : null;
}

/** Whether the body `hash` is one of the open chrome fragments of the page `page` (a full-page route). */
export async function isChromeBodyOf(route: string, page: string, hash: string, reads: ChromeReads): Promise<boolean> {
  if (plainPagePath(route) !== null || !Object.hasOwn(reads.pages, page)) return false;
  const chrome = await reads.chrome();
  if (!chrome) return false;
  const paths = pageChromePaths(chrome, reads.pages[page].metadata?.fields);
  const rules = await reads.accessRules();
  return CHROME_SLOTS.some((slot) => {
    const path = paths[slot];
    const isFragment = path !== undefined && Object.hasOwn(reads.pages, path);
    return isFragment && hashOf(reads.pages[path].body) === hash && isOpenPath(rules, path);
  });
}
