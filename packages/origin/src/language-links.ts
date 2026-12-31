// What a page is sent with for its other languages (docs/contracts/releases-delivery.md §3.9): the `hreflang` links
// of a live page, and on every channel the counterparts as data for the site's own code. Both come from one group,
// worked out for each answer from the release that answers, with one lookup of a page for each language. A live page
// sees the pages that this delivery would show to a stranger right now; a preview sees every page of its own.
import type { AccessRules } from '@foliwake/release-formats/advertised';
import {
  type CounterpartFact,
  type GroupReads,
  groupOf,
  headLinks,
  previewGroupReads,
  readerFacts,
  releaseGroupReads,
} from '@foliwake/release-formats/language-groups';
import type { Alternate } from '@foliwake/release-formats/release-page';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { SiteConfig } from '@foliwake/release-formats/site-config';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';

import { accessConfigOf, emergencyRestriction } from './access.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { siteSettingsOf } from './live-delivery.js';

/** The files of a code release, by which its site.yaml is found. */
type CodeFiles = Parameters<typeof siteSettingsOf>[2];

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

/** The links for search engines, and the counterparts for the site's code; both empty for a page that is alone. */
export interface PageLanguages {
  alternates: Alternate[];
  translations: CounterpartFact[];
}

export const NO_LANGUAGES: PageLanguages = Object.freeze({ alternates: [], translations: [] });

/** The pages of the live release that this delivery shows to a stranger now: its rules, its restrictions, no token. */
async function liveReads(state: HandlerState, { entries, codeReleaseId, chrome }: LinkedPage): Promise<GroupReads> {
  const release = {
    access: await rulesOf(state, codeReleaseId),
    closedWithoutRules: state.access !== null,
    fragments: fragmentPaths(chrome, entries),
  };
  const isDenied = (other: string) => emergencyRestriction(state, other) === 'forbidden';
  return releaseGroupReads(entries, release, isDenied);
}

/**
 * What a live page is sent with. Links: every language of it that anybody may open and index, itself too, only with a
 * live address. Facts: every language of it that anybody may open. Nothing for a page that is alone or closed, and
 * nothing without `languages` in the code.
 */
export async function livePageLanguages(
  state: HandlerState,
  { languages }: SiteConfig,
  linked: LinkedPage,
): Promise<PageLanguages> {
  if (languages === undefined) return NO_LANGUAGES;
  const { path } = linked;
  const group = groupOf(languages, path, await liveReads(state, linked));
  const origin = state.liveUrl;
  const links = origin === null ? [] : headLinks(languages, group, path);
  return {
    alternates: links.map(({ hreflang, path: to }) => ({ hreflang, href: `${origin}${to}` })),
    translations: readerFacts(group, path),
  };
}

/** The `languages` of a preview's code. A site.yaml that cannot be used gives none, and never fails the page. */
async function previewSettings(state: HandlerState, codeReleaseId: string, codeRelease: CodeFiles) {
  try {
    return (await siteSettingsOf(state, codeReleaseId, codeRelease)).languages;
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    state.log(`[origin] preview: no languages of a page: ${error.message}`);
    return undefined;
  }
}

/**
 * What a page of a preview, or of a branch host, is sent with: no links, and as facts every language of it among the
 * pages of this preview. Whoever sees a preview may see all of it, so no rule closes a page here.
 */
export async function previewPageLanguages(
  state: HandlerState,
  codeRelease: CodeFiles,
  { path, entries, codeReleaseId, chrome }: LinkedPage,
): Promise<PageLanguages> {
  const languages = await previewSettings(state, codeReleaseId, codeRelease);
  if (languages === undefined) return NO_LANGUAGES;
  const reads = previewGroupReads(entries, fragmentPaths(chrome, entries));
  return { alternates: [], translations: readerFacts(groupOf(languages, path, reads), path) };
}

/** Their part of a page's validator (page-identity.ts `addedValidator`): none for a page that is alone. */
export function languagesAdded({ alternates, translations }: PageLanguages): Record<string, unknown> {
  return {
    ...(alternates.length > 0 ? { alternates } : {}),
    ...(translations.length > 0 ? { translations } : {}),
  };
}
