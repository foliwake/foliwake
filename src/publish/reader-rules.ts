// Pages with closed blocks (`full` of an entry) against the code they are released with. An entry names the right that
// opens its full version, so each one is compared with the code itself: code may add `readers` over live pages, and no
// page goes out with code that does not declare its right. Nor is such a page the header or footer of other pages: they
// are composed and cached for every reader alike.
//
// The rule is given every entry of a release: any page may name another one as its header or footer.
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';

import { named } from './binding-checks.js';
import type { CodeArtifact } from './code-artifact.js';
import { PublishError, type PublishErrorCode } from './errors.js';
import type { CodeReleaseId, ContentEntry } from './records.js';
import type { PublisherSteps } from './step-types.js';

type Entries = Readonly<Record<string, ContentEntry>>;
type ClosedPage = ContentEntry & Required<Pick<ContentEntry, 'full'>>;

/** What the rule reads of a code release. */
export interface ReaderCode {
  id: CodeReleaseId;
  readers: ReadersSetting | undefined;
  chrome: SiteChrome | null | undefined;
}

export const readerCodeOf = ({ id, readers, shell }: CodeArtifact): ReaderCode => ({
  id,
  readers,
  chrome: shell.chrome,
});

const isClosed = (page: ContentEntry): page is ClosedPage => page.full !== undefined;

/** One look at each page of a release: most releases have no closed page, and pay for nothing more. */
const closedPagesOf = (pages: readonly ContentEntry[]): ClosedPage[] => pages.filter(isClosed);

const nothingChanged = 'Nothing was changed.';

function refuse(code: PublishErrorCode, pages: readonly ClosedPage[], message: string): never {
  const ids = pages.map(({ page_id: pageId }) => pageId).sort();
  throw new PublishError(code, `Page(s) ${named(ids)} ${message} ${nothingChanged}`);
}

function refuseRights(pages: readonly ClosedPage[], { id, readers }: ReaderCode): void {
  const unfit = pages.filter(({ full }) => full.right !== readers?.right);
  if (unfit.length === 0) return;
  const { right } = unfit[0].full;
  if (readers === undefined) {
    refuse(
      'ACCESS_NOT_CONFIGURED',
      unfit,
      `have blocks with \`{access=${right}}\`, and the site.yaml of code release ${id} has no \`readers\`. Release ` +
        `code with \`readers: { right: ${right} }\` first, or take the marks off the pages.`,
    );
  }
  refuse(
    'ACCESS_RIGHT_UNKNOWN',
    unfit,
    `have blocks with \`{access=${right}}\`, and the right of code release ${id} is ${readers.right}. To change the ` +
      `right of a site, change site.yaml and every mark together, then run \`migration prepare\` with the new code.`,
  );
}

function refuseFragments(entries: Entries, { id, chrome }: ReaderCode): void {
  const fragments = [...fragmentPaths(chrome, entries)].filter((path) => Object.hasOwn(entries, path));
  const shared = closedPagesOf(fragments.map((path) => entries[path]));
  if (shared.length === 0) return;
  refuse(
    'ACCESS_UNSUPPORTED',
    shared,
    `have closed blocks, and with code release ${id} they are the header or footer of other pages, which is the same ` +
      'for every reader. Take the marks off them, or name other pages as the header and footer.',
  );
}

function refuseUnfit(pages: readonly ClosedPage[], entries: Entries, code: ReaderCode): void {
  if (pages.length === 0) return;
  refuseRights(pages, code);
  refuseFragments(entries, code);
}

/**
 * Refuses the entries of a release whose closed pages do not fit `code`. `pages`: the entries as a list, when the caller
 * has it.
 */
export function refuseReaderPages(
  entries: Entries,
  code: ReaderCode,
  pages: readonly ContentEntry[] = Object.values(entries),
): void {
  refuseUnfit(closedPagesOf(pages), entries, code);
}

const PREVIEW_ON_OTHER_CODE =
  'have closed blocks, and live code has no `readers` in its site.yaml, so the preview cannot show them on other code. ' +
  'Release the code with `readers` first and then mark the pages, or run `migration prepare` with that code.';

/** The same rule for entries whose code is known by its ID. A release without closed pages reads nothing for it. */
export function readerRules({ policyOf, chromeOf }: Pick<PublisherSteps, 'policyOf' | 'chromeOf'>) {
  async function checkPages(pages: readonly ClosedPage[], entries: Entries, id: CodeReleaseId): Promise<void> {
    if (pages.length === 0) return;
    const [{ readers }, chrome] = await Promise.all([policyOf(id), chromeOf(id)]);
    refuseUnfit(pages, entries, { id, readers, chrome });
  }

  const checkReaderPages = (entries: Entries, id: CodeReleaseId): Promise<void> =>
    checkPages(closedPagesOf(Object.values(entries)), entries, id);

  /**
   * The entries of a preview: `compiled` is the code they are for, `recorded` the one its release names. Listeners are
   * asked about the reader level of the recorded code only, so that code must have `readers` too.
   */
  async function checkPreviewReaderPages(
    entries: Entries,
    { compiled, recorded }: { compiled: CodeReleaseId; recorded: CodeReleaseId },
  ): Promise<void> {
    const pages = closedPagesOf(Object.values(entries));
    await checkPages(pages, entries, compiled);
    if (pages.length === 0 || compiled === recorded) return;
    const { readers } = await policyOf(recorded);
    if (readers === undefined) refuse('ACCESS_NOT_CONFIGURED', pages, PREVIEW_ON_OTHER_CODE);
  }

  return { checkReaderPages, checkPreviewReaderPages };
}
