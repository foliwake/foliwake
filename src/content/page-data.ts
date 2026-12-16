// The data links of one page (page.ts, only on a site with the `data` setting): every link to a data file is checked
// (path rules, then the file and its companions, src/files/provider.ts), marked for its HTML and listed in
// `PageResult.data`. It runs before blocks are read, so a data link in a block field renders like one in the body.
import path from 'node:path';

import type { Definition, Link, LinkReference, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import type { DataSettings, FileKindId } from '../files/kinds.js';
import type { DataProvider, DescribedData } from '../files/provider.js';
import { type DataLinkMark, markDataLink } from './data-link-html.js';
import { checkDataReference, isDataLink } from './data-reference.js';
import { type Report, retype, startOf } from './page-walk.js';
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
}

export interface PageDataFacts extends PageDataOptions {
  contentRoot: string;
  absoluteFile: string;
  report: Report;
  result: PageResult;
}

/** The data step readPageBlocks runs before blocks read their fields; undefined without the setting. */
export function dataStep(
  tree: Root,
  data: PageDataOptions | undefined,
  page: Omit<PageDataFacts, keyof PageDataOptions>,
) {
  if (!data) return undefined;
  const facts: PageDataFacts = { ...data, ...page };
  return (layout: SectionLayout | null) => prepareDataLinks(tree, layout, facts);
}

/** The render option of a page that links data: its sanitizer allows the data link attributes. */
export function dataLinksOption(result: PageResult): { dataLinks?: true } {
  return result.data === undefined ? {} : { dataLinks: true };
}

/** Checks and marks every data link of the tree, in document order; reports each problem at its link. */
export async function prepareDataLinks(tree: Root, layout: SectionLayout | null, facts: PageDataFacts): Promise<void> {
  const described = new Map<string, DescribedData>();
  for (const link of dataLinksOf(tree, facts.settings)) {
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

// The data links of the tree, reference links resolved in place (as page-walk.ts resolves them).
function dataLinksOf(tree: Root, settings: DataSettings): Link[] {
  const definitions = new Map<string, Definition>();
  visitParents(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const links: Link[] = [];
  visitParents(tree, (node) => {
    if (node.type === 'linkReference') {
      const link = resolvedLink(node, definitions);
      if (link && isDataLink(link.url, settings)) links.push(link);
    } else if (node.type === 'link' && isDataLink(node.url, settings)) {
      links.push(node);
    }
  });
  return links;
}

function resolvedLink(node: LinkReference, definitions: Map<string, Definition>): Link | null {
  const definition = definitions.get(node.identifier);
  if (!definition) return null;
  return retype(node, { type: 'link', url: definition.url, title: definition.title ?? null }) as unknown as Link;
}

// The narration staleness warning of an MP3 link (narration.ts); before the link gets its media address.
async function checkNarration(
  link: Link,
  file: DescribedData,
  page: { tree: Root; layout: SectionLayout | null; facts: PageDataFacts },
) {
  const audio = file.source;
  const chapter = chapterAt(page.tree, page.layout, link.position?.start.offset ?? 0);
  const problem = await narrationProblem(page.facts.contentRoot, audio, chapter);
  if (problem) page.facts.report(problem.code, startOf(link), problem.message, problem.fix);
}

// A large local copy beside its pointer passed only a part of its check: said, so that nobody takes it for the whole.
function reportPartlyChecked(link: Link, facts: PageDataFacts, { source }: DescribedData): void {
  const message =
    `${JSON.stringify(link.url)} is the file its pointer names (size and SHA-256), but only its first bytes were ` +
    'checked here. The server checks a file of this size whole before a page can be previewed or published with it.';
  const fix = `To check the whole file on this computer, run \`foliwake index verify <folder>/${source}\`.`;
  facts.report('CONTENT_DATA_PARTLY_CHECKED', startOf(link), message, fix);
}

// The described file of one link, or null (reported).
async function checkDataLink(link: Link, facts: PageDataFacts, described: Map<string, DescribedData>) {
  const { contentRoot, absoluteFile, settings, provider, report } = facts;
  const checked = await checkDataReference({ contentRoot, sourceFile: absoluteFile, reference: link.url, settings });
  if (!checked.ok) {
    report(checked.code, startOf(link), checked.message, checked.fix);
    return null;
  }
  const known = described.get(checked.source);
  if (known) return known;
  const description = await provider.describe(checked.source, JSON.stringify(link.url));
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
