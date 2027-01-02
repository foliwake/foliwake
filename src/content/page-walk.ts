// The document steps of one page (page.ts): the blocks of its dialect, then one document-order
// walk that records headings, raw HTML, links and the ordered tasks (components and images) that
// need asynchronous checks.

import type { Element } from 'hast';
import type { Code, Definition, Image, ImageReference, Link, LinkReference, Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { TemplateRegistry } from '@foliwake/release-formats/templates';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { type ComponentBlockNode, type MappedBlock, extractBlocks } from './blocks.js';
import { MARK_START } from './block-opener.js';
import type { BlockPack } from './pack.js';
import type { SectionLayout } from './sections.js';
import { reportUnreadBlocks } from './unread-blocks.js';
import { type AssetStep, readAssetNames } from './page-assets.js';
import { type CatalogLinks, resolveCatalogLinks } from './catalog-links.js';
import { headingAnchors } from './page-heading-anchors.js';
import { type PageReferences, type ResolvedReferences, resolveReferences } from './reference-resolve.js';
import type { SiteBlockImage } from './site-blocks.js';
import { readPageSiteBlocks, reportPackMissing } from './site-block-step.js';
import { type Diagnostic, type DiagnosticInput, makeDiagnostic } from './diagnostics.js';
import { isLinkNode, nestedLinkIssue } from './markdown-field.js';
import { aboutAsset, checkLinkUrl } from './urls.js';
import { reportUnnamedLinks } from './link-name.js';
import { aboutLink, isDataLinkNode } from './data-link-html.js';
import { DATA_NOT_ALLOWED, notAllowedProblem } from './data-not-allowed.js';
import { tableIssues } from './tables.js';
import type { HeadingMark } from './page-headings.js';
import type { PageComponentName, PageIndex, PageResult } from './page.js';

export type Report = (
  code: string,
  position: SourcePosition,
  message: string,
  fix?: string | null,
  extra?: Partial<DiagnosticInput>,
) => number;

/** Reports into the diagnostics of the page `file`. */
export const reportInto =
  (diagnostics: Diagnostic[], file: string): Report =>
  (code, position, message, fix = null, extra = {}) =>
    diagnostics.push(makeDiagnostic({ code, file, ...position, message, fix, ...extra }));

// Ordered asynchronous work of one page: images, then component fences.
export type PageTask =
  | { kind: 'image'; node: Image }
  | { kind: 'component'; node: Code; render?: () => Element }
  | { kind: 'block'; node: ComponentBlockNode; block: MappedBlock; render?: () => Element };

/** Turns a node into another node type in place (same object; `type` and the given fields replaced). */
export function retype<T extends object, U extends object>(node: T, fields: U): Omit<T, keyof U> & U {
  return Object.assign(node, fields);
}

export function startOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('processPage: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

function preview(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > 40 ? `${oneLine.slice(0, 40)}…` : oneLine;
}

export interface PageBlocksStep {
  tree: Root;
  text: string;
  dialect: string | null;
  siteBlocks: { pack: BlockPack | null; problem?: string; soft?: boolean } | undefined;
  templates: TemplateRegistry | null | undefined;
  frontMatter: { template: string | null; authoringInvalid: boolean };
  references: PageReferences | undefined;
  result: PageResult;
  file: string;
  report: Report;
  diagnostics: Diagnostic[];
  /** The sections of a `blocks-v3` page, which have left its tree (page-versions.ts); null on every other page. */
  sectionLayout: SectionLayout | null;
  /** The page's data links (page-data.ts), checked before any block reads its fields. */
  prepareData: (layout: SectionLayout | null) => Promise<void>;
  /** The page's media catalog items (page-assets.ts): their names are read once no metadata is in the tree. */
  assetStep: AssetStep;
}

/** What the blocks of a page give the rest of processPage. */
export interface PageBlocks {
  blockNames: PageComponentName[];
  mappedBlocks: MappedBlock[];
  siteBlockNames: string[];
  siteImages: SiteBlockImage[];
  sectionLayout: SectionLayout | null;
  referenceKinds: string[];
  /** The page's links to files of the media catalog, to be recorded from its HTML. */
  catalogLinks: CatalogLinks;
}

/** What the page used from reference tables and took from collections; nothing on a page without references. */
function keepResolved(result: PageResult, resolved: ResolvedReferences): void {
  if (resolved.use) result.references = resolved.use;
  if (resolved.entities) result.entities = resolved.entities;
}

/** Warns about blocks shown as text. `blocks-v1` refuses them itself; an invalid `authoring` is an error already. */
function warnUnreadBlocks({ tree, text, dialect, siteBlocks, frontMatter, report }: PageBlocksStep): void {
  if (dialect === 'blocks-v1' || frontMatter.authoringInvalid) return;
  const isKnown = (name: string): boolean => siteBlocks?.pack?.blocks.has(name) === true;
  reportUnreadBlocks(tree, text, { readsBlocks: dialect !== null, isKnown, report });
}

type BlockIssue = ReturnType<typeof extractBlocks>['issues'][number];

const blockDiagnostic = (file: string, { position, ...issue }: BlockIssue): Diagnostic =>
  makeDiagnostic({ ...issue, file, ...position });

/** The blocks of the page's dialect; null when strict site blocks have no definitions (reported: the page stops). */
export async function readPageBlocks(step: PageBlocksStep): Promise<PageBlocks | null> {
  const { tree, text, dialect, siteBlocks, templates, frontMatter, references, result, file, report } = step;
  const { diagnostics, sectionLayout, prepareData, assetStep } = step;
  // Markdown blocks (`authoring: blocks-v1` only): markers and owned children
  // become componentBlock nodes before the generic walk, which never sees
  // the owned children. Pages without the opt-in are not touched.
  const blockNames: PageComponentName[] = [];
  let mappedBlocks: MappedBlock[] = [];
  const siteBlockNames: string[] = [];
  let siteImages: SiteBlockImage[] = [];
  // Inline references: after sections leave the tree (metadata is literal) and before any block reads its fields.
  let referenceKinds: string[] = [];
  // Links to files of the media catalog: before the references, so that their scheme is no kind of one.
  const readCatalogLinks = async (): Promise<CatalogLinks> => {
    readAssetNames(assetStep, tree, result);
    return resolveCatalogLinks(tree, { ...assetStep, report, result });
  };
  const catalogLinks = await readCatalogLinks();
  const resolve = (): void => {
    warnUnreadBlocks(step); // the sections are out of the tree, the blocks are still in it
    const resolved = resolveReferences(tree, result, references, report);
    referenceKinds = resolved.kinds;
    keepResolved(result, resolved);
    // References are resolved, so a term is known to lead somewhere; the blocks still have theirs in the tree.
    reportUnnamedLinks(tree, report);
  };
  if (dialect === 'blocks-v2' || dialect === 'blocks-v3') {
    // Heading anchors `## Title {#id}` (from blocks-v2): before the blocks are read, so
    // heading fields inside blocks get their IDs too; one namespace per page. On a page with sections they are read
    // with them.
    if (dialect === 'blocks-v2') headingAnchors(tree, text, report);
    resolve();
    await prepareData(sectionLayout);
    // Site blocks: read against the block definitions the caller supplies —
    // the working directory's for `page check`/`dev`, a code release's for preview/publish.
    const step = readPageSiteBlocks({
      tree,
      text,
      dialect,
      siteBlocks,
      templates,
      template: frontMatter.template,
      file,
      report,
      diagnostics,
    });
    if (step.missingAt) {
      reportPackMissing(report, step.missingAt, siteBlocks?.problem);
      return null;
    }
    const { extracted } = step;
    siteBlockNames.push(...extracted.names);
    blockNames.push(
      ...extracted.names.filter((name) => siteBlocks?.soft !== true || siteBlocks.pack?.blocks.has(name) === true),
    ); // a problem box is no component
    siteImages = extracted.images;
    for (const name of [...extracted.names].sort()) {
      const signature = siteBlocks?.pack?.blocks.get(name)?.signature;
      if (signature) result.siteBlocks[name] = signature;
    }
  } else if (dialect !== null) {
    const extracted = extractBlocks(tree, text);
    diagnostics.push(...extracted.issues.map((issue) => blockDiagnostic(file, issue)));
    mappedBlocks = extracted.blocks;
    if (extracted.issues.length > 0) blockNames.push(...extracted.names);
  }
  if (dialect !== 'blocks-v2' && dialect !== 'blocks-v3') {
    resolve();
    await prepareData(null);
  }
  catalogLinks.reportProblems(tree);
  return { blockNames, mappedBlocks, siteBlockNames, siteImages, sectionLayout, referenceKinds, catalogLinks };
}

interface WalkFacts {
  text: string;
  index: PageIndex;
  report: Report;
  definitions: Map<string, Definition>;
  headings: HeadingMark[];
  tasks: PageTask[];
}

export function walkPage(
  tree: Root,
  {
    text,
    mappedBlocks,
    index,
    report,
  }: { text: string; mappedBlocks: MappedBlock[]; index: PageIndex; report: Report },
): { headings: HeadingMark[]; tasks: PageTask[] } {
  // Definitions for reference-style links and images (first one wins).
  const definitions = new Map<string, Definition>();
  visitParents(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });

  // One document-order walk: headings, raw HTML, links, and ordered tasks
  // (components and images) that need asynchronous checks.
  const headings: HeadingMark[] = [];
  const tasks: PageTask[] = [];
  const facts: WalkFacts = { text, index, report, definitions, headings, tasks };
  visitParents(tree, (node, ancestors) => {
    const parent = ancestors[ancestors.length - 1];
    if ((node as unknown as { type: string }).type === 'componentBlock') {
      const blockNode = node as unknown as ComponentBlockNode;
      const block = mappedBlocks[blockNode.data.block];
      if (block) tasks.push({ kind: 'block', node: blockNode, block });
      return;
    }
    switch (node.type) {
      case 'heading':
        headings.push({ level: node.depth, ...startOf(node) });
        break;
      // Tables (§3.6): ragged rows normalised; empty and malformed tables reported, as warnings.
      case 'table':
      case 'paragraph':
        for (const issue of tableIssues(node, text)) report(issue.code, issue.position, issue.message, issue.fix);
        break;
      case 'html':
        report(
          'CONTENT_RAW_HTML',
          startOf(node),
          `Raw HTML is not allowed: ${JSON.stringify(preview(node.value))}.`,
          'Remove the HTML or write it as Markdown. To show it as text, write `&lt;` instead of `<`.',
        );
        break;
      case 'link':
      case 'linkReference':
        visitLink(facts, node, ancestors);
        break;
      case 'image':
      case 'imageReference':
        visitImage(facts, node);
        break;
      case 'code':
        visitCode(facts, node, parent);
        break;
      default:
    }
  });
  return { headings, tasks };
}

function visitLink({ index, report, definitions }: WalkFacts, node: Link | LinkReference, ancestors: Nodes[]): void {
  let url: string;
  let title: string | null;
  if (node.type === 'linkReference') {
    const definition = definitions.get(node.identifier);
    if (!definition) return;
    url = definition.url;
    title = definition.title ?? null;
    // Resolve in place so the renderer only sees plain links.
    retype(node, { type: 'link', url, title });
  } else {
    url = node.url;
    title = node.title ?? null;
  }
  const about = node.type === 'link' ? aboutLink(node) : aboutAsset(url);
  // <a> inside <a> is invalid HTML: an error, never a silent repair.
  if (ancestors.some(isLinkNode)) {
    const nested = nestedLinkIssue(url);
    report(nested.code, startOf(node), nested.message, nested.fix, about);
  }
  const notAllowed = notAllowedProblem(node);
  if (notAllowed) report(DATA_NOT_ALLOWED, startOf(node), notAllowed.message, notAllowed.fix);
  const checked = checkLinkUrl(url);
  if (!checked.ok) {
    report('CONTENT_URL_SCHEME', startOf(node), checked.message, checked.fix, about);
  } else if (checked.pathname !== null && !isDataLinkNode(node)) {
    index.links.push({ pathname: checked.pathname, url, ...startOf(node) });
  }
}

function visitImage({ definitions, tasks }: WalkFacts, node: Image | ImageReference): void {
  let image: Image;
  if (node.type === 'imageReference') {
    const definition = definitions.get(node.identifier);
    if (!definition) return;
    image = retype(node, { type: 'image', url: definition.url, title: definition.title ?? null });
  } else {
    image = node;
  }
  tasks.push({ kind: 'image', node: image });
}

function fenceInfoFix(info: string): string {
  if (info.includes(MARK_START)) return 'A component fence cannot be closed; only a `:::name` block of the site can.';
  return `Write only \`component\` after the fence and put \`name: ${info.split(/\s+/)[0]}\` inside the fence.`;
}

function visitCode({ report, tasks }: WalkFacts, node: Code, parent: Nodes): void {
  const lang = node.lang ?? null;
  if (lang === 'component') {
    const nested = parent.type !== 'root' || startOf(node).column !== 1;
    if (nested) {
      report(
        'COMPONENT_FENCE_NESTED',
        startOf(node),
        'A component fence must be at the top level of the page, starting at column 1.',
        'Move the fence out of the list or block quote and remove its indentation.',
      );
    } else if (node.meta) {
      report(
        'COMPONENT_FENCE_INFO',
        startOf(node),
        `The component fence info string must be exactly "component", found "component ${node.meta}".`,
        fenceInfoFix(node.meta),
      );
    } else {
      tasks.push({ kind: 'component', node });
    }
  } else if (lang !== null && lang.toLowerCase() === 'component') {
    report(
      'COMPONENT_FENCE_CASE',
      startOf(node),
      `Fence info string "${lang}" is not "component"; it is rendered as ordinary code.`,
      'Write `component` in lowercase to make this a component.',
    );
  }
}
