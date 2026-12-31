// The data links of one page (page.ts): on a site with the `files` setting every link to a data file is checked
// (path rules, then the file and its companions, src/files/provider.ts), marked for its HTML and listed in
// `PageResult.data`. It runs before blocks are read, so a data link in a block field renders like one in the body.
// On every site, a link to a data file of a kind the site does not take is marked as such (data-not-allowed.ts).
import path from 'node:path';

import type { Link, Root } from 'mdast';

import type { DataSettings, FileKindId } from '../files/kinds.js';
import type { DataProvider, DescribedData } from '../files/provider.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type DataLinkMark, markDataLink } from './data-link-html.js';
import { markIfNotAllowed } from './data-not-allowed.js';
import { checkDataReference, isDataLink, kindNotAllowed } from './data-reference.js';
import { linksOf } from './page-links.js';
import { type Report, startOf } from './page-walk.js';
import { chapterAt, narrationProblem } from './narration.js';
import type { SectionLayout } from './sections.js';
import type { PageResult } from './page.js';

/** One data file a page links (PageResult.data, keyed by its content-root-relative path). */
export interface PageDataFile {
  /** The address the link points at (`/media/<path>` in dev). */
  url: string;
  kind: FileKindId;
  type: string;
  bytes: number;
  /** GeoJSON only. */
  features?: number;
  /** The companion record, when the file has one (content-root-relative). */
  record?: string;
  /** The files prepared next to the data file, named by the record. */
  companions: Array<{ name: string; kind: string; type: string; bytes: number }>;
  /** Only when a pointer file (`<path>.ptr`) stands for the file (file-layer §4): its digest is the page's input. */
  pointer?: true;
}

/** What processPage gives the data step: the site's setting and where data files are described. */
export interface PageDataOptions {
  settings: DataSettings;
  provider: DataProvider;
  /** The folders this build has listed already (local-path.ts findExactFile); absent: listed for each file. */
  names?: FolderNames | undefined;
}

export interface PageDataFacts extends PageDataOptions {
  contentRoot: string;
  absoluteFile: string;
  report: Report;
  result: PageResult;
}

/** The data step readPageBlocks runs before blocks read their fields. */
export function dataStep(
  tree: Root,
  data: PageDataOptions | undefined,
  page: Omit<PageDataFacts, keyof PageDataOptions>,
) {
  return async (layout: SectionLayout | null): Promise<void> => {
    const settings = data?.settings ?? null;
    for (const link of linksOf(tree, (url) => kindNotAllowed(url, settings) !== null)) markIfNotAllowed(link, settings);
    if (data) await prepareDataLinks(tree, layout, { ...data, ...page });
  };
}

/** The render option of a page that links data or files of the catalog: its sanitizer allows their attributes. */
export function dataLinksOption({ data, assets }: PageResult): { dataLinks?: true } {
  const linksFiles = assets?.uses.some(({ use }) => use === 'file') ?? false;
  return data === undefined && !linksFiles ? {} : { dataLinks: true };
}

/** Checks and marks every data link of the tree, in document order; reports each problem at its link. */
export async function prepareDataLinks(tree: Root, layout: SectionLayout | null, facts: PageDataFacts): Promise<void> {
  const described = new Map<string, DescribedData>();
  for (const link of linksOf(tree, (url) => isDataLink(url, facts.settings))) {
    const file = await checkDataLink(link, facts, described);
    markDataLink(link, file && markOf(file));
    if (file?.kind === 'audio') await checkNarration(link, file, { tree, layout, facts });
    if (file) link.url = file.url;
  }
  if (described.size > 0) facts.result.data = pageDataOf(described);
}

// The name comes from the path the link resolved to: for a file behind a pointer that is the file, not its `.ptr`.
function markOf(file: DescribedData): DataLinkMark {
  return { type: file.contentType, kind: file.kind, name: path.posix.basename(file.source) };
}

// The narration staleness warning of an MP3 link (narration.ts); before the link gets its media address.
async function checkNarration(
  link: Link,
  file: DescribedData,
  page: { tree: Root; layout: SectionLayout | null; facts: PageDataFacts },
) {
  const audio = file.source;
  const chapter = chapterAt(page.tree, page.layout, link.position?.start.offset ?? 0);
  const problem = await narrationProblem(page.facts, audio, chapter);
  if (problem) page.facts.report(problem.code, startOf(link), problem.message, problem.fix);
}

const verifyFix = (source: string): string =>
  `To check the whole file on this computer, run \`foliwake index verify <folder>/${source}\`.`;
const SERVER_CHECK_FIX = 'There is nothing to do: the server checks the whole file when `foliwake asset add` sends it.';

// A large local copy beside its pointer passed only a part of its check: said, so that nobody takes it for the whole.
function reportPartlyChecked(link: Link, facts: PageDataFacts, { source, kind }: DescribedData): void {
  const message =
    `${JSON.stringify(link.url)} is the file its pointer names (size and SHA-256), but only its first bytes were ` +
    'checked here. The server checks a file of this size whole before a page can be previewed or published with it.';
  const fix = kind === 'indexed' ? verifyFix(source) : SERVER_CHECK_FIX;
  facts.report('CONTENT_DATA_PARTLY_CHECKED', startOf(link), message, fix);
}

// The described file of one link, or null (reported).
async function checkDataLink(link: Link, facts: PageDataFacts, described: Map<string, DescribedData>) {
  const { contentRoot, absoluteFile, settings, provider, names, report } = facts;
  const input = { contentRoot, sourceFile: absoluteFile, reference: link.url, settings, names };
  const checked = await checkDataReference(input);
  if (!checked.ok) {
    report(checked.code, startOf(link), checked.message, checked.fix);
    return null;
  }
  const known = described.get(checked.source);
  if (known) return known;
  const description = await provider.describe(checked.source, JSON.stringify(link.url), names);
  if (!description.ok) {
    report(description.code, startOf(link), description.message, description.fix);
    return null;
  }
  described.set(checked.source, description);
  if (description.partlyChecked) reportPartlyChecked(link, facts, description);
  return description;
}

// PageResult.data: sorted by path, so the same page always gives the same result.
function pageDataOf(described: Map<string, DescribedData>): Record<string, PageDataFile> {
  const sorted = [...described].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(sorted.map(([source, file]) => [source, pageDataFile(file)]));
}

function pageDataFile(file: DescribedData): PageDataFile {
  const companions = file.companions.map(({ name, kind, contentType, bytes }) => ({
    name,
    kind,
    type: contentType,
    bytes,
  }));
  return {
    url: file.url,
    kind: file.kind,
    type: file.contentType,
    bytes: file.bytes,
    ...(file.features === undefined ? {} : { features: file.features }),
    ...(file.record === null ? {} : { record: file.record }),
    companions,
    ...(file.pointer === undefined ? {} : { pointer: true as const }),
  };
}
