// The body of a page: its blocks, pictures, links and HTML, from the tree that page.ts has read.

import type { Root as HastRoot } from 'hast';
import type { Root } from 'mdast';
import type { PageImageSetting } from '@foliwake/release-formats/site-config';
import { wrapInSections } from './sections.js';
import { type Diagnostic, hasErrors } from './diagnostics.js';
import type { FrontMatterResult } from './frontmatter.js';
import { mdastToHast, renderHast, type RenderOptions } from './render.js';
import { checkHeadings, isFragmentField } from './page-headings.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { readPageAccess } from './access-marks.js';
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
import { type AssetStep, assetStepOf } from './page-assets.js';
import { prepareFenceTask } from './page-fences.js';
import { checkQuestionIds } from './page-questions.js';
import { dataLinksOption, dataStep } from './page-data.js';
import type { PageComponentName, PageIndex, PageMediaVariant, PageResult, ProcessPageOptions } from './page.js';

/** A page whose front matter is read; the body is added to `result`, `index` and the diagnostics. */
export interface ReadPage {
  tree: Root;
  text: string;
  dialect: string | null;
  frontMatter: FrontMatterResult;
  result: PageResult;
  index: PageIndex;
  file: string;
  /** Whether its source made the page of a document (page-mapping.ts). */
  isConverted: boolean;
  report: Report;
  diagnostics: Diagnostic[];
}

/** What of the page's options its body depends on. */
export type BodyOptions = Pick<
  ProcessPageOptions,
  | 'contentRoot'
  | 'absoluteFile'
  | 'media'
  | 'siteBlocks'
  | 'templates'
  | 'imageLoading'
  | 'references'
  | 'artRoot'
  | 'data'
  | 'assets'
  | 'pageImage'
  | 'names'
  | 'readers'
>;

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

/** Compiles the body of a page. `result.body` stays null when the page has an error. */
export async function compileBody(page: ReadPage, options: BodyOptions): Promise<void> {
  const { tree, text, dialect, frontMatter, result, index, file, isConverted, report, diagnostics } = page;
  const { contentRoot, absoluteFile, media: mediaProvider, siteBlocks, templates, references } = options;
  const { readers, artRoot, data, assets, names, imageLoading = 'lazy', pageImage = null } = options;

  const access = readPageAccess({ tree, text, dialect, fields: result.fields, readers, isConverted, report });
  if (access !== null) {
    const fix = 'Remove the marks until this version of Foliwake can compile them.';
    report('ACCESS_UNSUPPORTED', { line: 1, column: 1 }, 'Closed blocks are not compiled yet.', fix);
  }
  const assetStep = assetStepOf(assets);
  const prepareData = dataStep(tree, data, { contentRoot, absoluteFile, report, result });
  const blockStep = { tree, text, dialect, siteBlocks, templates, frontMatter, references, result, file, report };
  const blocks = await readPageBlocks({ ...blockStep, diagnostics, prepareData, assetStep });
  if (blocks === null) return;
  const { blockNames, mappedBlocks, siteImages } = blocks;

  const { headings, tasks } = walkPage(tree, { text, mappedBlocks, index, report });

  const { media, images, describeMedia, describeAsset } = pageMedia(mediaProvider, assetStep.assets, names);
  const components: PageComponentName[] = [...blockNames];
  // Fence question IDs on this page, in document order (§4.6: unique per page).
  const questionIds: Array<{ id: string; position: SourcePosition }> = [];
  const facts: PageTaskFacts = {
    contentRoot,
    absoluteFile,
    file,
    report,
    diagnostics,
    describeMedia,
    result,
    index,
    components,
    headings,
    questionIds,
    artRoot,
    names,
    describeAsset,
    ...assetStep,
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
