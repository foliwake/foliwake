// What a live operation owes the pages that are one page in several languages (`languages` in site.yaml,
// docs/contracts/releases-delivery.md §3.9). Nothing is stored for them: a delivery works out the links of a page from
// the release that answers. So an operation has two things to do. It names the pages whose links are other ones
// afterwards, for the caches to give up, by the paths that changed and never by a walk through the site; and it tells
// which pages are left out, and what to write. A site without the lines pays nothing here.
import { leftOutAmong, leftOutReport, pagesWithOtherLinks } from '@foliwake/release-formats/language-changes';
import { type GroupReads, releaseGroupReads } from '@foliwake/release-formats/language-groups';
import type { LanguageSettings } from '@foliwake/release-formats/language-settings';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';

import type { PublishIntent } from './db.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentReleaseRecord } from './records.js';
import { type SideSteps, sitemapSides } from './sitemap-sides.js';

type Entries = ContentReleaseRecord['entries'];

export interface LanguageLinkOptions extends SideSteps {
  languagesOf(codeRelease: CodeReleaseId): Promise<LanguageSettings | null>;
}

/** A pair of content and code. */
export interface ReleasePair {
  code: CodeReleaseId;
  entries: Entries;
}

/** What a content operation changes: the pages at `urls`, from `before` to `after`. */
export interface LinkedChange {
  before: ReleasePair;
  after: ReleasePair;
  /** The paths it refreshes; the pages whose links change are added. */
  urls: Set<string>;
  /** Every page is refreshed anyway. */
  allHtml: boolean;
}

export function languageLinkSteps(core: PublisherCore, options: LanguageLinkOptions) {
  const { languagesOf, chromeOf, closedWithoutRules } = options;
  const { readRules } = sitemapSides(core, options);

  /** The pages of a pair as a group reads them, by the rules of its code as the store has them now. */
  async function readsOf({ code, entries }: ReleasePair): Promise<GroupReads> {
    const { access } = await readRules(code);
    const fragments = fragmentPaths(await chromeOf(code), entries);
    return releaseGroupReads(entries, { access, closedWithoutRules, fragments });
  }

  function note(intent: PublishIntent, settings: LanguageSettings, reads: GroupReads, paths: Iterable<string>): void {
    const report = leftOutReport(settings, leftOutAmong(settings, reads, paths));
    if (report !== null) intent.language_report = report;
  }

  /**
   * For an operation that changes pages: adds the pages whose links or facts are other ones afterwards to the paths it
   * refreshes, and notes which of its own pages are left out (of all pages, when it brings other code). Called for
   * each attempt, so a rebase works it out again against what is live then.
   */
  async function refreshLinkedPages(intent: PublishIntent, change: LinkedChange): Promise<void> {
    delete intent.language_report;
    const settings = await languagesOf(change.after.code);
    if (settings === null) return;
    const changed = [...change.urls];
    const after = await readsOf(change.after);
    // Other code, which a rollback to an older release can bring, may leave out any page of the site.
    const otherCode = change.before.code !== change.after.code;
    note(intent, settings, after, otherCode ? Object.keys(change.after.entries) : changed);
    // Other code refreshes every page, and so does a page that becomes a header or footer (`allHtml`, decided before
    // this is called): with either, a page can leave its group without being among the changed ones.
    if (change.allHtml || otherCode) return;
    const before = await readsOf(change.before);
    for (const path of pagesWithOtherLinks(settings, before, after, changed)) change.urls.add(path);
  }

  /** For an operation that brings other code: notes which pages of the site are left out by its `languages`. */
  async function noteLeftOutPages(intent: PublishIntent, pair: ReleasePair): Promise<void> {
    delete intent.language_report;
    const settings = await languagesOf(pair.code);
    if (settings !== null) note(intent, settings, await readsOf(pair), Object.keys(pair.entries));
  }

  /**
   * For a preview: notes which of its pages the code that goes live with it would leave out. The pages are read only
   * when that code has `languages`.
   */
  async function notePreviewPages(intent: PublishIntent, code: CodeReleaseId, entries: () => Promise<Entries>) {
    delete intent.language_report;
    if ((await languagesOf(code)) !== null) await noteLeftOutPages(intent, { code, entries: await entries() });
  }

  return { refreshLinkedPages, noteLeftOutPages, notePreviewPages };
}
