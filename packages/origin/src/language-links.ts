// The `hreflang` links of a live page: the pages of its release that are the same page in other languages
// (docs/contracts/releases-delivery.md §3.9), as this delivery would show each of them to a stranger right now. Worked
// out for each answer from the release that answers, with one lookup of a page for each language.
import type { AccessRules } from '@foliwake/release-formats/advertised';
import { groupOf, headLinks, releaseGroupReads } from '@foliwake/release-formats/language-groups';
import type { Alternate } from '@foliwake/release-formats/release-page';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { SiteConfig } from '@foliwake/release-formats/site-config';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';

import { accessConfigOf, emergencyRestriction } from './access.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';

/** The page that asks, and the release it is of. */
export interface LinkedPage {
  path: string;
  entries: Readonly<Record<string, ContentEntry>>;
  codeReleaseId: string;
  chrome: SiteChrome | null | undefined;
}

/**
 * The rules of the release as the sitemap reads them. A file that cannot be used closes every page for the links, as it
 * does for the sitemap, and never fails the page: a Worker has refused the request before, and a Node delivery, which
 * applies no rules to pages, serves the page as it would without `languages`.
 */
async function rulesOf(state: HandlerState, codeReleaseId: string): Promise<AccessRules> {
  try {
    const config = await accessConfigOf(state, codeReleaseId);
    return config === null ? { state: 'none' } : { state: 'rules', config };
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    state.log(`[origin] no links between languages: ${error.message}`);
    return { state: 'unreadable', problem: error.message };
  }
}

/**
 * The links the page is sent with: every language of it that anybody may open and index, itself too; none for a page
 * that is alone, closed or not to be indexed, and none without `languages` in the code or a live address.
 */
export async function pageAlternates(
  state: HandlerState,
  { languages }: SiteConfig,
  { path, entries, codeReleaseId, chrome }: LinkedPage,
): Promise<Alternate[]> {
  const origin = state.liveUrl;
  if (languages === undefined || origin === null) return [];
  const release = {
    access: await rulesOf(state, codeReleaseId),
    closedWithoutRules: state.access !== null,
    fragments: fragmentPaths(chrome, entries),
  };
  const isDenied = (other: string) => emergencyRestriction(state, other) === 'forbidden';
  const group = groupOf(languages, path, releaseGroupReads(entries, release, isDenied));
  return headLinks(languages, group, path).map(({ hreflang, path: to }) => ({ hreflang, href: `${origin}${to}` }));
}
