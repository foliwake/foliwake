// The versions of a page. An ordinary page has one body. A page with closed blocks (access-marks.ts) has two, from one
// reading of its file: `body`, without the blocks for the holders of the site's right, and `full.body`, without the
// blocks for everybody else. Each is compiled as a page of its own, from a copy of the tree that has never held the
// other blocks, so no later step has to know about them.
//
// What a page names once is read once, before the copies: front matter, heading anchors and sections. A section whose
// only content was taken out is not in that version: neither are its ID and its style.
import type { RootContent } from 'mdast';
import { type PageAccess, readPageAccess } from './access-marks.js';
import { type Diagnostic, hasErrors } from './diagnostics.js';
import { type BodyOptions, type ReadPage, compileBody } from './page-body.js';
import { headingAnchors } from './page-heading-anchors.js';
import type { PageLink, PageResult, ProcessPageOptions } from './page.js';
import { reportInto } from './page-walk.js';
import { type SectionLayout, readSections } from './sections.js';
import { blockMarkerOf } from './site-blocks.js';
import { reportLostLinks } from './version-links.js';

type CompileOptions = BodyOptions & Pick<ProcessPageOptions, 'readers'>;
type WrittenPage = Omit<ReadPage, 'sectionLayout'>;

/** Compiles the body of a page, or both bodies. `result.body` stays null when the page has an error. */
export async function compilePageBody(page: WrittenPage, { readers, ...options }: CompileOptions): Promise<void> {
  const { tree, text, dialect, result, isConverted, report } = page;
  const access = readPageAccess({ tree, text, dialect, fields: result.fields, readers, isConverted, report });
  const read: ReadPage = { ...page, sectionLayout: dialect === 'blocks-v3' ? takeSections(page) : null };
  const closed = access === null ? null : closedRanges(read, access);
  if (access !== null && closed !== null) return compileVersions(read, closed, access.right, options);
  await compileBody(read, options);
  // A mark that was read is obeyed, or the page has no body: its blocks are nested or not closed, which is an error.
  if (access !== null && result.body !== null) throw new Error('Generator bug: a page with marks has one body');
}

/** Heading anchors, then sections: separators and metadata leave the tree. They share the IDs of the page. */
function takeSections({ tree, text, report }: WrittenPage): SectionLayout {
  return readSections(tree, text, headingAnchors(tree, text, report), report);
}

/** The nodes of a page's marked blocks, by who does not see them. */
interface ClosedRanges {
  /** Blocks for the holders of the right: not in the public version. */
  members: Set<RootContent>;
  /** Blocks for everybody else: not in the full version. */
  guests: Set<RootContent>;
}

/** The marked blocks from their opening to their closing line; null when the blocks of the page do not pair up. */
function closedRanges({ tree, text }: ReadPage, { inverse }: PageAccess): ClosedRanges | null {
  const ranges: ClosedRanges = { members: new Set(), guests: new Set() };
  let open: Set<RootContent> | null = null;
  let isOpen = false;
  for (const child of tree.children) {
    const marker = blockMarkerOf(child, text);
    if (marker?.kind === 'open') {
      if (isOpen) return null;
      isOpen = true;
      const guest = inverse.get(child.position?.start.line ?? 0);
      open = guest === undefined ? null : guest ? ranges.guests : ranges.members;
    }
    open?.add(child);
    if (marker?.kind !== 'close') continue;
    if (!isOpen) return null;
    isOpen = false;
    open = null;
  }
  return isOpen ? null : ranges;
}

async function compileVersions(
  page: ReadPage,
  { members, guests }: ClosedRanges,
  right: string,
  options: BodyOptions,
): Promise<void> {
  const contents = page.sectionLayout && sectionContents(page.sectionLayout, page.tree.children);
  const openPage = versionOf(page, contents, members);
  const fullPage = versionOf(page, contents, guests);
  const linked = { ...page, path: page.result.path };
  const versions = [
    { version: openPage, readers: `readers without \`${right}\`` },
    { version: fullPage, readers: `readers with \`${right}\`` },
  ];
  reportLostLinks(linked, versions, page.report);
  const open = await compileVersion(page, openPage, options);
  const full = await compileVersion(page, fullPage, options);
  join(page, open, full);
  reportUnsupported(page, [open.result, full.result]);
  const { result, diagnostics } = page;
  const complete = !hasErrors(diagnostics) && open.result.body !== null && full.result.body !== null;
  result.body = complete ? open.result.body : null;
  if (complete) result.full = { right, body: full.result.body as string };
}

type Version = Pick<ReadPage, 'result' | 'index' | 'diagnostics'>;

type VersionTree = Pick<ReadPage, 'tree' | 'sectionLayout'>;

/** A copy of the page without the nodes of `without`. */
function versionOf(
  { tree, sectionLayout }: ReadPage,
  contents: readonly RootContent[][] | null,
  without: ReadonlySet<RootContent>,
): VersionTree {
  const children = tree.children.filter((child) => !without.has(child));
  return {
    tree: structuredClone({ ...tree, children }),
    sectionLayout: sectionLayout && contents && layoutWithout(sectionLayout, contents, without),
  };
}

async function compileVersion(page: ReadPage, version: VersionTree, options: BodyOptions): Promise<Version> {
  const diagnostics: Diagnostic[] = [];
  const report = reportInto(diagnostics, page.file);
  const result = structuredClone(page.result);
  const index = { ...page.index, links: [] };
  await compileBody({ ...page, ...version, result, index, diagnostics, report }, options);
  return { result, index, diagnostics };
}

const rendersNothing = ({ type }: RootContent): boolean => type === 'yaml' || type === 'definition';

const offsetOf = ({ position }: RootContent): number => position?.start.offset ?? 0;

/** What each section renders, in the order of the sections; both lists are in the order of the page. */
function sectionContents({ sections }: SectionLayout, children: readonly RootContent[]): RootContent[][] {
  const contents: RootContent[][] = sections.map(() => []);
  let at = 0;
  for (const child of children) {
    while (at + 1 < sections.length && sections[at + 1].startOffset <= offsetOf(child)) at += 1;
    if (!rendersNothing(child)) contents[at].push(child);
  }
  return contents;
}

/** The sections that the taken nodes leave with content, and those that had none before. A page keeps at least one. */
function layoutWithout(
  { sections, attributeNames }: SectionLayout,
  contents: readonly RootContent[][],
  without: ReadonlySet<RootContent>,
): SectionLayout {
  const kept = sections.filter((_, at) => {
    const content = contents[at];
    return content.length === 0 || content.some((child) => !without.has(child));
  });
  return { sections: kept.length > 0 ? kept : sections.slice(0, 1), attributeNames };
}

const union = <T>(...lists: ReadonlyArray<readonly T[]>): T[] => [...new Set(lists.flat())];

/** The first of the items that `keyOf` calls the same. */
function unionBy<T>(keyOf: (item: T) => unknown, ...lists: ReadonlyArray<readonly T[]>): T[] {
  const first = new Map<string, T>();
  for (const item of lists.flat()) {
    const key = JSON.stringify(keyOf(item));
    if (!first.has(key)) first.set(key, item);
  }
  return [...first.values()];
}

/**
 * The page's facts are the public version's (its body, its page image), but what the page depends on is of both: the
 * files it was made from, the files and the blocks it needs, and its links, which are all checked.
 */
function join({ result, index, diagnostics }: ReadPage, open: Version, full: Version): void {
  Object.assign(result, open.result, {
    components: union(open.result.components, full.result.components),
    siteBlocks: { ...open.result.siteBlocks, ...full.result.siteBlocks },
    images: union(open.result.images, full.result.images).sort(),
    media: unionBy(({ url }) => url, open.result.media, full.result.media),
  });
  index.links.push(...unionBy((link: PageLink) => link, open.index.links, full.index.links));
  diagnostics.push(...unionBy((diagnostic: Diagnostic) => diagnostic, open.diagnostics, full.diagnostics));
}

const UNSUPPORTED = {
  assetNames: 'pictures or files of the media catalog',
  data: 'data files',
  entities: 'collections',
  references: 'reference links',
} satisfies Partial<Record<keyof PageResult, string>>;

/** What a page with closed blocks cannot use yet: these record what one page took, and it has two versions. */
function reportUnsupported({ report }: ReadPage, versions: readonly PageResult[]): void {
  const keys = Object.keys(UNSUPPORTED) as Array<keyof typeof UNSUPPORTED>;
  const used = keys.filter((key) => versions.some((result) => result[key] !== undefined));
  if (used.length === 0) return;
  const message = `A page with closed blocks cannot use ${used.map((key) => UNSUPPORTED[key]).join(', ')} yet.`;
  const fix = 'Use pictures from the content folder and ordinary links, or move the closed blocks to another page.';
  report('ACCESS_UNSUPPORTED', { line: 1, column: 1 }, message, fix);
}
