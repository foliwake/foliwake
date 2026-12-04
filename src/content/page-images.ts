// The images of one page (page.ts): every image is checked and described once by the media
// provider; Markdown images, component image fields, `hero`/`question` block images and the image
// fields of site blocks.

import type { Element } from 'hast';
import type { ImageData } from 'mdast';
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { nodeOffset, type ParsedYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { type Diagnostic, makeDiagnostic } from './diagnostics.js';
import { IMAGE_FIXES, checkImageReference } from './media.js';
import { componentHast, imageProperties, questionHast, questionLanguage } from './render.js';
import type { ComponentValidation } from './schemas.js';
import type { SiteBlockImage } from './site-blocks.js';
import type { HeadingMark } from './page-headings.js';
import { type PageTask, type Report, startOf } from './page-walk.js';
import { questionLanguageIssue } from './page-questions.js';
import type { PageComponentName, PageIndex, PageResult } from './page.js';
import type { DescribedImage, MediaDescription, MediaProvider } from '../media/index.js';

export interface PageImageFacts {
  contentRoot: string;
  absoluteFile: string;
  file: string;
  report: Report;
  diagnostics: Diagnostic[];
  describeMedia: (mediaSource: string) => Promise<MediaDescription>;
  /** The page result so far: its `country` field picks the variant of an art key. */
  result?: Pick<PageResult, 'fields'>;
  /** The folder whose `_art/` the page's art keys resolve in (art-keys.ts artRootOf); absent: `contentRoot`. */
  artRoot?: string | undefined;
}

/** The page's country for art keys (its `country` field, mapped or in front matter), or null. */
function countryOf(facts: PageImageFacts): string | null {
  const country = facts.result?.fields?.country;
  return typeof country === 'string' ? country : null;
}

/** The tasks of a page: its image facts and what the tasks add to the page. */
export interface PageTaskFacts extends PageImageFacts {
  result: PageResult;
  index: PageIndex;
  components: PageComponentName[];
  headings: HeadingMark[];
  questionIds: Array<{ id: string; position: SourcePosition }>;
}

export function pageMedia(mediaProvider: MediaProvider) {
  // content-root-relative source → provider description (§5.2,
  // variants). Only successful descriptions are listed in `media`.
  const media = new Map<string, DescribedImage>();
  const images = new Set<string>(); // every valid local reference (original source paths)
  const described = new Map<string, MediaDescription>();
  const describeMedia = async (mediaSource: string): Promise<MediaDescription> => {
    images.add(mediaSource);
    let description = described.get(mediaSource);
    if (!description) {
      description = await mediaProvider.describe(mediaSource);
      described.set(mediaSource, description);
      if (description.ok) media.set(mediaSource, description);
    }
    return description;
  };
  return { media, images, describeMedia };
}

export async function prepareBlockTask(
  facts: PageTaskFacts,
  task: Extract<PageTask, { kind: 'block' }>,
): Promise<void> {
  const { contentRoot, absoluteFile, result, report, describeMedia, components, headings } = facts;
  const { block } = task;
  if (!components.includes(block.name)) components.push(block.name);
  const blockImages = new Map<string, DescribedImage>();
  let blockOk = true;
  if (block.name === 'hero') headings.push({ level: 2, ...block.titlePosition });
  let language: ReturnType<typeof questionLanguage> = null;
  if (block.name === 'question') {
    language = questionLanguage(result.lang ?? SHELL_LANG);
    if (!language) {
      blockOk = false;
      const issue = questionLanguageIssue(result.lang ?? SHELL_LANG);
      report('COMPONENT_QUESTION_LANGUAGE', block.position, issue.message, issue.fix, {
        component: 'question',
        field: null,
      });
    }
  }
  if (block.image) {
    const image = block.image;
    const country = countryOf(facts);
    const input = { contentRoot, sourceFile: absoluteFile, reference: image.src, country, artRoot: facts.artRoot };
    const checked = await checkImageReference(input);
    if (!checked.ok) {
      blockOk = false;
      report(checked.code, image.position, checked.message, checked.fix, { component: block.name, field: image.field });
    } else {
      const description = await describeMedia(checked.source);
      if (!description.ok) {
        blockOk = false;
        report(description.code, image.position, description.message, IMAGE_FIXES[description.code] ?? null, {
          component: block.name,
          field: image.field,
        });
      } else {
        blockImages.set(image.field, description);
        if (!block.value.image?.alt) {
          report(
            'CONTENT_IMAGE_ALT_MISSING',
            image.position,
            'The image has no alt text; it is rendered with alt="".',
            'Describe the image: `![what the image shows](…)`. Leave it empty only for decorative images.',
            { component: block.name, field: 'image.alt' },
          );
        }
      }
    }
  }
  if (blockOk) {
    if (block.name === 'hero')
      task.render = () => componentHast({ name: 'hero', value: block.value }, blockImages, new Map());
    else if (language) {
      const lang = language;
      task.render = () => questionHast(block.value, blockImages.get('image.src'), lang);
    }
  }
}

export async function prepareImageTask(
  facts: PageImageFacts,
  task: Extract<PageTask, { kind: 'image' }>,
): Promise<void> {
  const { contentRoot, absoluteFile, report, describeMedia } = facts;
  const { node } = task;
  const country = countryOf(facts);
  const input = { contentRoot, sourceFile: absoluteFile, reference: node.url, country, artRoot: facts.artRoot };
  const checked = await checkImageReference(input);
  if (!checked.ok) {
    report(checked.code, startOf(node), checked.message, checked.fix);
    return;
  }
  const description = await describeMedia(checked.source);
  if (!description.ok) {
    report(description.code, startOf(node), description.message, IMAGE_FIXES[description.code] ?? null);
    return;
  }
  if (!node.alt) {
    report(
      'CONTENT_IMAGE_ALT_MISSING',
      startOf(node),
      'The image has no alt text; it is rendered with alt="".',
      'Describe the image: `![what the image shows](…)`. Leave it empty only for decorative images.',
    );
  }
  const data: ImageData & { imageDescription: DescribedImage } = {
    ...(node.data ?? {}),
    imageDescription: description,
  };
  node.data = data;
}

/** The front matter field that names the page image (its social preview, og:image). */
export const PAGE_IMAGE_FIELD = 'image';

// The field's position is not kept (page fields have none), so its problems point at the front matter.
const FRONT_MATTER_START = { line: 1, column: 1 };

/**
 * The page image: the image the page field `image` names, checked and described like a body image (so it is
 * published with the page), its largest variant recorded as `result.image`. A page without the field has none.
 */
export async function preparePageImage(facts: PageTaskFacts): Promise<void> {
  const { contentRoot, absoluteFile, report, describeMedia, result } = facts;
  if (!Object.hasOwn(result.fields ?? {}, PAGE_IMAGE_FIELD)) return;
  const reference = result.fields?.[PAGE_IMAGE_FIELD];
  const extra = { field: PAGE_IMAGE_FIELD };
  if (typeof reference !== 'string') {
    const fix = 'Write one image path relative to this file, e.g. `image: ./images/cover.jpg`.';
    report('CONTENT_IMAGE_PATH', FRONT_MATTER_START, 'The page image must be one image path, not a list.', fix, extra);
    return;
  }
  const input = { contentRoot, sourceFile: absoluteFile, reference, country: countryOf(facts), artRoot: facts.artRoot };
  const checked = await checkImageReference(input);
  if (!checked.ok) return void report(checked.code, FRONT_MATTER_START, checked.message, checked.fix, extra);
  const description = await describeMedia(checked.source);
  if (!description.ok) {
    const fix = IMAGE_FIXES[description.code] ?? null;
    return void report(description.code, FRONT_MATTER_START, description.message, fix, extra);
  }
  result.image = description.src;
}

export async function checkFenceImages(
  facts: PageImageFacts,
  validated: ComponentValidation,
  parsed: ParsedYaml,
): Promise<{ images: Map<string, DescribedImage>; imagesOk: boolean }> {
  const { contentRoot, absoluteFile, file, diagnostics, describeMedia } = facts;
  const country = countryOf(facts);
  const images = new Map<string, DescribedImage>();
  let imagesOk = true;
  for (const image of validated.images) {
    const input = { contentRoot, sourceFile: absoluteFile, reference: image.value, country, artRoot: facts.artRoot };
    const checked = await checkImageReference(input);
    if (!checked.ok) {
      imagesOk = false;
      diagnostics.push(
        makeDiagnostic({
          code: checked.code,
          file,
          ...parsed.position(nodeOffset(image.node)),
          component: validated.name,
          field: image.field,
          message: checked.message,
          fix: checked.fix,
        }),
      );
      continue;
    }
    const description = await describeMedia(checked.source);
    if (!description.ok) {
      imagesOk = false;
      diagnostics.push(
        makeDiagnostic({
          code: description.code,
          file,
          ...parsed.position(nodeOffset(image.node)),
          component: validated.name,
          field: image.field,
          message: description.message,
          fix: IMAGE_FIXES[description.code] ?? null,
        }),
      );
      continue;
    }
    images.set(image.field, description);
  }
  return { images, imagesOk };
}

// Images of site blocks, image fields and images inside field text: checked and described
// exactly like body images (so they count in `images` and `media`, and publication uploads
// their variants). Then an image field's <figure> gets the <img> and the caption (the
// Markdown image title, as text); an image inside text gets the properties of its <img>.
export async function placeSiteImages(facts: PageImageFacts, siteImages: SiteBlockImage[]): Promise<void> {
  const { contentRoot, absoluteFile, report, describeMedia } = facts;
  const country = countryOf(facts);
  for (const siteImage of siteImages) {
    const { image, component, field } = siteImage;
    const extra = { component, field };
    const input = { contentRoot, sourceFile: absoluteFile, reference: image.url, country, artRoot: facts.artRoot };
    const checked = await checkImageReference(input);
    if (!checked.ok) {
      report(checked.code, startOf(image), checked.message, checked.fix, extra);
      continue;
    }
    const description = await describeMedia(checked.source);
    if (!description.ok) {
      report(description.code, startOf(image), description.message, IMAGE_FIXES[description.code] ?? null, extra);
      continue;
    }
    if (!image.alt) {
      report(
        'CONTENT_IMAGE_ALT_MISSING',
        startOf(image),
        'The image has no alt text; it is rendered with alt="".',
        'Describe the image: `![what the image shows](…)`. Leave it empty only for decorative images.',
        extra,
      );
    }
    fillSiteImage(siteImage, imageProperties(description, image.alt ?? ''));
  }
}

function fillSiteImage({ kind, element, image }: SiteBlockImage, properties: Element['properties']): void {
  if (kind === 'inline') {
    element.properties = properties;
    return;
  }
  const img: Element = { type: 'element', tagName: 'img', properties, children: [] };
  const caption: Element | null = image.title
    ? { type: 'element', tagName: 'figcaption', properties: {}, children: [{ type: 'text', value: image.title }] }
    : null;
  element.children = caption ? [img, caption] : [img];
}
