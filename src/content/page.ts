// One Markdown file → page result (§2–§6). Site-level checks live in site.ts.

import path from 'node:path';
import type { Root as HastRoot } from 'hast';
import type { Root } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import type { PageImageSetting } from '@foliwake/release-formats/site-config';
import type { TemplateRegistry } from '@foliwake/release-formats/templates';
import type { BlockName } from './blocks.js';
import type { BlockPack } from './pack.js';
import { readSections, wrapInSections } from './sections.js';
import type { PageEntityUse } from './entity-references.js';
import type { PageReferenceUse, PageReferences } from './reference-resolve.js';
import { type Diagnostic, hasErrors, makeDiagnostic, sortDiagnostics } from './diagnostics.js';
import { type FrontMatterResult, validateFrontMatter } from './frontmatter.js';
import { emptyFileFix, readFrontMatter } from './page-front-matter.js';
import type { MappedValues, PageMapping } from './page-mapping.js';
import { listImageReferences, rawImageReferences, rawLinkUrls } from './page-image-references.js';
import { READ_FIXES, type SourceRead, readSource } from './page-source.js';
import { mdastToHast, renderHast, type RenderOptions } from './render.js';
import type { ComponentName } from './schemas.js';
import { remarkTables } from './tables.js';
import { checkHeadings, isFragmentField } from './page-headings.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import type { ImageVariant, MediaProvider } from '../media/index.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type PageBlocks, type PageTask, type Report, readPageBlocks, retype, walkPage } from './page-walk.js';
import {
  type PageTaskFacts,
  namesPageImage,
  pageMedia,
  placeSiteImages,
  prepareBlockTask,
  prepareImageTask,
  preparePageImage,
} from './page-images.js';
import { firstPagePicture, setPageImage } from './page-picture.js';
import { type AssetStep, type NamedAsset, type PageAssets, type PageAssetUse, assetStepOf } from './page-assets.js';
import { prepareFenceTask } from './page-fences.js';
import { checkQuestionIds } from './page-questions.js';
import { type PageDataFile, type PageDataOptions, dataLinksOption, dataStep } from './page-data.js';

/** One media variant a page uses. */
export interface PageMediaVariant {
  source: string;
  url: string;
  width: number;
}

/**
 * A component a page uses: the YAML catalogue, or `question` (a `:::question`
 * block or a fence `name: question`; declared only by sites that use it).
 */
export type PageComponentName = ComponentName | BlockName | (string & {});

/**
 * A page (PageResult, §4.4 metadata plus `file`): every key present, in this
 * order. `lang` is null when the front matter has none.
 */
export interface PageResult {
  htmlContract: number;
  id: string | null;
  path: string | null;
  title: string | null;
  description: string | null;
  lang: string | null;
  /** The template the page names; absent when it names none. */
  template?: string;
  /** Page fields (open front matter keys); absent when the page has none, so other results stay as they were. */
  fields?: FrontMatterResult['fields'];
  /** The URL of the page image: front matter `image` (page-images.ts), else a chosen one (page-picture.ts). */
  image?: string;
  /** Its candidates, widths ascending, as the media provider describes them. Present exactly when `image` is. */
  imageSrcset?: ImageVariant[];
  /** The values a source path mapping rule gave this file (page-mapping.ts); absent without one. Part of its input digest. */
  mapped?: MappedValues;
  /**
   * The effective dialect, recorded in the page's entry: absent on a site with no default
   * unless the page names `blocks-v3`, so entries of such sites keep their digests.
   */
  authoring?: string;
  /** The dialect the front matter names, so the page does not depend on the site default. Absent otherwise. */
  namedDialect?: string;
  /** content-root-relative posix path */
  source: string;
  /** cwd-relative posix path (diagnostics) */
  file: string;
  components: PageComponentName[];
  /** site blocks the page uses (`blocks-v2`): name → signature of the definition it was compiled with; {} otherwise */
  siteBlocks: Record<string, string>;
  media: PageMediaVariant[];
  /** inline references (reference-resolve.ts): tables used by kind, their release images; absent without any */
  references?: PageReferenceUse;
  /** what it took from collections (entity-references.ts): its uses, and their versions; absent without any */
  entities?: PageEntityUse;
  /** what it took from the media catalog (page-assets.ts): its uses, versions and items; absent without any */
  assets?: PageAssetUse;
  /** every item of the media catalog the page names, also in a block that was not rendered; absent without any */
  assetNames?: NamedAsset[];
  /** every valid local image reference (original source paths), sorted */
  images: string[];
  /** The data files the page links (page-data.ts), by content-root-relative path; absent without any. */
  data?: Record<string, PageDataFile>;
  body: string | null;
  diagnostics: Diagnostic[];
}

/** A path-absolute link of a page, checked against the site's pages. */
export interface PageLink {
  pathname: string;
  url: string;
  line: number;
  column: number;
}

/** Site-index facts of a page, used by the site-level checks. */
export interface PageIndex {
  idPosition: SourcePosition | null;
  pathPosition: SourcePosition | null;
  links: PageLink[];
}

export interface ProcessedPage {
  result: PageResult;
  index: PageIndex;
}

/** buildSite `renderPages`: whether to render a page (`id` is null when unusable). */
export type RenderPagesFilter = (page: { id: string | null; source: string }) => boolean;

export interface ProcessPageOptions {
  cwd: string;
  contentRoot: string;
  absoluteFile: string;
  media: MediaProvider;
  renderPages?: RenderPagesFilter | undefined;
  /**
   * Site blocks for `authoring: blocks-v2` pages: the pack of the code
   * release the page is rendered with (`pack: null` = the site has no valid pack).
   * Absent (publication paths): such pages are refused, not rendered.
   */
  siteBlocks?: { pack: BlockPack | null; problem?: string; soft?: boolean } | undefined;
  /**
   * The templates of the code the page is compiled against (null: it has none).
   * Absent: the caller has no such code (a source scan), so the template rules are not applied.
   */
  templates?: TemplateRegistry | null | undefined;
  /** The `authoring` of the site.yaml of the code the page is compiled against (null or absent: no default). */
  authoringDefault?: string | null | undefined;
  /** How browsers load images (site setting `media.loading`; absent: `lazy`). */
  imageLoading?: RenderOptions['imageLoading'] | undefined;
  /** The page text, instead of reading `absoluteFile` (block examples, src/blocks/render.ts); the file names diagnostics. */
  sourceRead?: SourceRead | undefined;
  /** The file's source path mapping (buildSite `mapper`, page-mapping.ts); absent or null: none applies. */
  mapping?: PageMapping | null | undefined;
  /** Inline reference tables of the compilation code; absent (a source scan without code): not resolved. */
  references?: PageReferences | undefined;
  /** The folder whose `_art/` the page's art keys resolve in (art-keys.ts artRootOf); absent: `contentRoot`. */
  artRoot?: string | undefined;
  /** The site's data setting and data provider (page-data.ts); absent: links to data files are ordinary links. */
  data?: PageDataOptions | undefined;
  /** How `asset:` references are resolved (page-assets.ts); absent or null: a page that has one is an error. */
  assets?: PageAssets | null | undefined;
  /** `first`: a page that names no image has the first picture of its body (page-picture.ts). Absent or null: none. */
  pageImage?: PageImageSetting | null | undefined;
  /** The folders this build has listed already (local-path.ts findExactFile); absent: listed for each file. */
  names?: FolderNames | undefined;
}

// No block definitions: a `blocks-v3` page may still have sections (see readSiteBlockPage).

// GFM pipe tables (§3.6) are the one extension beyond CommonMark.
const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).use(remarkTables).freeze();

/** The tree of a page's text, as every reader of pages parses it. */
export const parsePage = (text: string): Root => parser.parse(text);

export function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

/** Checks and prepares every block, image and fence of the page, in document order, then the page image. */
async function prepareTasks(facts: PageTaskFacts, tasks: readonly PageTask[]): Promise<void> {
  for (const task of tasks) {
    if (task.kind === 'block') {
      await prepareBlockTask(facts, task);
      continue;
    }
    if (task.kind === 'image') {
      await prepareImageTask(facts, task);
      continue;
    }
    await prepareFenceTask(facts, task);
  }
  await preparePageImage(facts);
}

/**
 * Processes one page.
 *
 * `result` is the PageResult (§4.4 metadata plus `file`) before site-level checks.
 */
export async function processPage({
  cwd, contentRoot, absoluteFile, media: mediaProvider, renderPages, siteBlocks, templates, authoringDefault = null,
  imageLoading = 'lazy', sourceRead, mapping = null, references, artRoot, data, assets, pageImage = null, names,
}: ProcessPageOptions): Promise<ProcessedPage> {
  const file = toPosix(path.relative(cwd, absoluteFile));
  const source = toPosix(path.relative(contentRoot, absoluteFile));
  const result: PageResult = {
    htmlContract: HTML_CONTRACT,
    id: null,
    path: null,
    title: null,
    description: null,
    lang: null,
    source,
    file,
    components: [],
    siteBlocks: {},
    media: [],
    images: [],
    body: null,
    diagnostics: [],
  };
  const index: PageIndex = { idPosition: null, pathPosition: null, links: [] };
  const diagnostics: Diagnostic[] = [];
  const report: Report = (code, position, message, fix = null, extra = {}) =>
    diagnostics.push(makeDiagnostic({ code, file, ...position, message, fix, ...extra }));
  const finish = (): ProcessedPage => {
    result.diagnostics = sortDiagnostics(diagnostics);
    return { result, index };
  };

  if (mapping?.kind === 'problem') {
    report(mapping.code, { line: 1, column: 1 }, mapping.message, mapping.fix);
    return finish();
  }
  const read = sourceRead ?? (await readSource(absoluteFile));
  if (read.code) {
    report(read.code, { line: 1, column: 1 }, read.message, READ_FIXES[read.code]);
    return finish();
  }
  const text = read.text;
  if (/^\s*$/u.test(text)) {
    report('CONTENT_EMPTY_FILE', { line: 1, column: 1 }, 'The file is empty.', emptyFileFix(mapping));
    return finish();
  }

  const tree = parser.parse(text);
  const frontMatter = readFrontMatter({ tree, text, file, mapping, templates, result, index, report, diagnostics });
  if (frontMatter === null) return finish();

  const dialect = dialectOf(frontMatter, authoringDefault);
  if (dialect !== null) result.authoring = dialect;
  if (frontMatter.authoring !== null) result.namedDialect = frontMatter.authoring;

  // Optional selection (buildSite `renderPages`): an unselected page keeps its
  // front matter (and its diagnostics) for the site index, but its body is not
  // rendered, its images are not resolved and its links are not checked.
  if (renderPages && !renderPages({ id: result.id, source })) {
    // Metadata values are literal: nothing in them is an image. Diagnostics are for rendered pages.
    if (dialect === 'blocks-v3') readSections(tree, text, [], () => undefined);
    result.images = listImageReferences(tree, contentRoot, absoluteFile);
    return finish();
  }

  const assetStep = assetStepOf(assets);
  const prepareData = dataStep(tree, data, { contentRoot, absoluteFile, report, result });
  const blockStep = { tree, text, dialect, siteBlocks, templates, frontMatter, references, result, file, report };
  const blocks = await readPageBlocks({ ...blockStep, diagnostics, prepareData, assetStep });
  if (blocks === null) return finish();
  const { blockNames, mappedBlocks, siteImages } = blocks;

  const { headings, tasks } = walkPage(tree, { text, mappedBlocks, index, report });

  const { media, images, describeMedia, describeAsset } = pageMedia(mediaProvider, assetStep.assets, names);
  const components: PageComponentName[] = [...blockNames];
  // Fence question IDs on this page, in document order (§4.6: unique per page).
  const questionIds: Array<{ id: string; position: SourcePosition }> = [];
  const facts: PageTaskFacts = {
    contentRoot, absoluteFile, file, report, diagnostics, describeMedia, result, index,
    components, headings, questionIds, artRoot, names, describeAsset, ...assetStep,
  };

  await prepareTasks(facts, tasks);

  checkQuestionIds(questionIds, report);
  await placeSiteImages(facts, siteImages);

  if (!isFragmentField(result.fields, report)) checkHeadings(headings, report);

  result.components = components;
  result.images = [...images].sort();
  result.media = mediaVariants(media);
  Object.assign(result, assetStep.assetUses.toResult());

  if (!hasErrors(diagnostics)) {
    renderTasks(tasks);
    await renderPage({ tree, blocks, result, diagnostics, dialect, imageLoading, pageImage, assetStep });
  }
  return finish();
}

interface RenderStep {
  tree: Root;
  blocks: PageBlocks;
  result: PageResult;
  diagnostics: readonly Diagnostic[];
  dialect: string | null;
  imageLoading: RenderOptions['imageLoading'];
  pageImage: PageImageSetting | null;
  assetStep: AssetStep;
}

// The body of a page without errors, and the files of the media catalog that it links. No body when a link to one got
// lost on the way: that is told from the HTML alone.
async function renderPage(step: RenderStep): Promise<void> {
  const { tree, blocks, result, diagnostics, dialect, imageLoading, pageImage, assetStep } = step;
  const { siteBlockNames, sectionLayout, referenceKinds, catalogLinks } = blocks;
  if (sectionLayout) wrapInSections(tree, sectionLayout);
  const html = mdastToHast(tree);
  if (await catalogLinks?.recordShown(html)) Object.assign(result, assetStep.assetUses.toResult());
  if (hasErrors(diagnostics)) return;
  if (pageImage === 'first') choosePageImage(result, html);
  const sectionAttributes = sectionLayout?.attributeNames ?? [];
  const sitePage = dialect === 'blocks-v2' || dialect === 'blocks-v3';
  const options = { dialect, sectionAttributes, imageLoading, referenceKinds, ...dataLinksOption(result) };
  result.body = renderHast(html, siteBlockNames, sitePage, options);
}

// The page image of a page that names none: a picture of its body, so nothing is looked up, used or published for it.
function choosePageImage(result: PageResult, body: HastRoot): void {
  if (namesPageImage(result)) return;
  const picture = firstPagePicture(body);
  if (picture !== null) setPageImage(result, picture);
}

// The prepared HTML of every component in the place of its node.
function renderTasks(tasks: readonly PageTask[]): void {
  for (const task of tasks) {
    if (task.kind === 'image') continue;
    if (!task.render) throw new Error('Generator bug: a component without errors was not prepared');
    const hast = task.render();
    retype(task.node, { type: 'componentFence', data: { hast } });
  }
}

// Every stored variant of every image (a CDN's srcset URLs are not), in order of first reference, widths ascending.
function mediaVariants(media: ReturnType<typeof pageMedia>['media']): PageMediaVariant[] {
  return [...media].flatMap(([mediaSource, description]) =>
    (description.stored ?? description.srcset).map((variant) => ({
      source: mediaSource,
      url: variant.url,
      width: variant.width,
    })),
  );
}

/**
 * Image references of a Markdown document exactly as written (Markdown images,
 * reference images and component image fields), in document order, lexically:
 * no file is read. Used by src/sources/plugin-helpers.ts. `authoringDefault`: the default
 * dialect of the site code the page will be compiled against.
 */
export function documentImageReferences(text: string, authoringDefault: string | null = null): string[] {
  const tree = parser.parse(text);
  // Metadata values are literal: nothing in them is an image.
  if (effectiveDialectOf(tree, authoringDefault) === 'blocks-v3') readSections(tree, text, [], () => undefined);
  return rawImageReferences(tree);
}

/**
 * The link destinations of a Markdown document as written (inline and reference links), in document order,
 * lexically: no file is read. Used to list a page's data links (src/sources/plugin-helpers.ts dataReferences).
 */
export function documentLinkUrls(text: string, authoringDefault: string | null = null): string[] {
  const tree = parser.parse(text);
  // Metadata values are literal: nothing in them is a link.
  if (effectiveDialectOf(tree, authoringDefault) === 'blocks-v3') readSections(tree, text, [], () => undefined);
  return rawLinkUrls(tree);
}

function effectiveDialectOf(tree: Root, authoringDefault: string | null): string | null {
  const first = tree.children[0];
  if (first?.type !== 'yaml') return authoringDefault;
  return dialectOf(validateFrontMatter(first, ''), authoringDefault);
}

// The dialect of a compilation: front matter wins; an invalid value is an error, not the default.
export function dialectOf(
  frontMatter: Pick<FrontMatterResult, 'authoring' | 'authoringInvalid'>,
  authoringDefault: string | null,
): string | null {
  if (frontMatter.authoringInvalid) return null;
  return frontMatter.authoring ?? authoringDefault;
}
