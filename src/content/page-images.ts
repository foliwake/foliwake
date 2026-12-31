// The images of one page (page.ts): every image is checked and described once by the media
// provider; Markdown images, component image fields, `hero`/`question` block images and the image
// fields of site blocks.

import type { Element } from 'hast';
import type { ImageData } from 'mdast';
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { isScalar, nodeOffset, type ParsedYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { type Diagnostic, makeDiagnostic } from './diagnostics.js';
import { type ImageLookupFacts, lookUpImage } from './image-lookup.js';
import {
  type AssetPlace,
  PAGE_IMAGE_OCCURRENCE,
  type PageAssets,
  type ShownAsset,
  fieldOccurrence,
  placeKey,
} from './page-assets.js';
import { ALT_MISSING, type MarkdownAlt, markdownAlt, yamlAlt } from './image-alt.js';
import { type PlacedImage, fillImage, imageElement } from './image-html.js';
import { placedImage, setPageImage } from './page-picture.js';
import { componentHast, questionHast, questionLanguage } from './render.js';
import type { ComponentValidation } from './schemas.js';
import type { SiteBlockImage } from './site-blocks.js';
import type { HeadingMark } from './page-headings.js';
import { type PageTask, type Report, startOf } from './page-walk.js';
import { questionLanguageIssue } from './page-questions.js';
import type { PageComponentName, PageIndex, PageResult } from './page.js';
import { aboutAsset } from './urls.js';
import type { DescribedImage, MediaDescription, MediaProvider } from '../media/index.js';
import type { FolderNames } from '../shared/folder-names.js';

export interface PageImageFacts extends ImageLookupFacts {
  file: string;
  diagnostics: Diagnostic[];
}

/** The tasks of a page: its image facts and what the tasks add to the page. */
export interface PageTaskFacts extends PageImageFacts {
  result: PageResult;
  index: PageIndex;
  components: PageComponentName[];
  headings: HeadingMark[];
  questionIds: Array<{ id: string; position: SourcePosition }>;
}

export function pageMedia(mediaProvider: MediaProvider, assets: PageAssets, names?: FolderNames) {
  // content-root-relative source, or the bound version of an item → description (§5.2, variants). Only successful
  // descriptions are listed in `media`; a placeholder or a draft of a working folder is no picture of the page.
  const media = new Map<string, DescribedImage>();
  const images = new Set<string>(); // every valid local reference (original source paths)
  const described = new Map<string, MediaDescription>();
  const describeMedia = async (mediaSource: string): Promise<MediaDescription> => {
    images.add(mediaSource);
    let description = described.get(mediaSource);
    if (!description) {
      description = await mediaProvider.describe(mediaSource, names);
      described.set(mediaSource, description);
      if (description.ok) media.set(mediaSource, description);
    }
    return description;
  };
  const describeAsset = async (asset: ShownAsset, place: AssetPlace): Promise<MediaDescription> => {
    const description = await assets.describe(asset, place);
    if (description.ok && asset.kind === 'bound') media.set(`~${asset.item}@${asset.n}`, description);
    return description;
  };
  return { media, images, describeMedia, describeAsset };
}

export async function prepareBlockTask(
  facts: PageTaskFacts,
  task: Extract<PageTask, { kind: 'block' }>,
): Promise<void> {
  const { result, report, components, headings } = facts;
  const { block } = task;
  if (!components.includes(block.name)) components.push(block.name);
  const blockImages = new Map<string, PlacedImage>();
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
    const found = await lookUpImage(facts, image.src, { at: image.position });
    if (!found.ok) {
      blockOk = false;
      const extra = { component: block.name, field: image.field, ...aboutAsset(image.src) };
      report(found.code, image.position, found.message, found.fix, extra);
    } else {
      const written = markdownAlt(block.value.image?.alt);
      blockImages.set(image.field, placedImage(found, written));
      const alt = found.altFor(written);
      if (alt.missing) {
        const extra = { component: block.name, field: 'image.alt', ...aboutAsset(image.src) };
        report('CONTENT_IMAGE_ALT_MISSING', image.position, ALT_MISSING.message, alt.fix ?? ALT_MISSING.fix, extra);
      }
      if (block.value.image) block.value.image.alt = alt.text;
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
  const { report } = facts;
  const { node } = task;
  const about = aboutAsset(node.url);
  const found = await lookUpImage(facts, node.url, { at: startOf(node) });
  if (!found.ok) {
    report(found.code, startOf(node), found.message, found.fix, about);
    return;
  }
  const written = markdownAlt(node.alt);
  const alt = found.altFor(written);
  if (alt.missing) {
    report('CONTENT_IMAGE_ALT_MISSING', startOf(node), ALT_MISSING.message, alt.fix ?? ALT_MISSING.fix, about);
  }
  node.alt = alt.text;
  const data: ImageData & { imageDescription: PlacedImage } = {
    ...(node.data ?? {}),
    imageDescription: placedImage(found, written),
  };
  node.data = data;
}

/** The front matter field that names the page image (its social preview, og:image). */
export const PAGE_IMAGE_FIELD = 'image';

// The field's position is not kept (page fields have none), so its problems point at the front matter.
const FRONT_MATTER_START = { line: 1, column: 1 };
// Before every place in the body, also in the order of a page's uses.
const BEFORE_BODY = { line: 0, column: 0 };

/** Whether the page names its image itself, rightly or wrongly: then none is chosen for it (page-picture.ts). */
export function namesPageImage({ fields = {} }: Pick<PageResult, 'fields'>): boolean {
  return Object.hasOwn(fields, PAGE_IMAGE_FIELD);
}

/**
 * The page image: the image the page field `image` names, checked and described like a body image (so it is
 * published with the page), recorded by setPageImage. A page without the field has none.
 */
export async function preparePageImage(facts: PageTaskFacts): Promise<void> {
  const { report, result } = facts;
  if (!namesPageImage(result)) return;
  const reference = result.fields?.[PAGE_IMAGE_FIELD];
  const extra = { field: PAGE_IMAGE_FIELD };
  if (typeof reference !== 'string') {
    const fix = 'Write one image path relative to this file, e.g. `image: ./images/cover.jpg`.';
    report('CONTENT_IMAGE_PATH', FRONT_MATTER_START, 'The page image must be one image path, not a list.', fix, extra);
    return;
  }
  const found = await lookUpImage(facts, reference, { at: BEFORE_BODY, occ: PAGE_IMAGE_OCCURRENCE });
  if (!found.ok) {
    const about = { ...extra, ...aboutAsset(reference) };
    return void report(found.code, FRONT_MATTER_START, found.message, found.fix, about);
  }
  setPageImage(result, found.description);
}

// The alt text beside an image field: `steps[0].image.alt` for `steps[0].image.src`.
function fenceImageAlt({ nodes }: ComponentValidation, field: string): MarkdownAlt {
  const alt = nodes.get(field.replace(/\.src$/, '.alt'));
  return yamlAlt(isScalar(alt) ? String(alt.value) : '');
}

export async function checkFenceImages(
  facts: PageImageFacts,
  validated: ComponentValidation,
  parsed: ParsedYaml,
  fence: SourcePosition,
): Promise<{ images: Map<string, PlacedImage>; imagesOk: boolean }> {
  const { file, diagnostics, occurrences } = facts;
  const ordinal = occurrences.fences.get(placeKey(fence));
  const images = new Map<string, PlacedImage>();
  let imagesOk = true;
  for (const image of validated.images) {
    const at = parsed.position(nodeOffset(image.node));
    const occ = ordinal === undefined ? {} : { occ: fieldOccurrence(ordinal, image.field) };
    const found = await lookUpImage(facts, image.value, { at, ...occ });
    if (found.ok) {
      images.set(image.field, placedImage(found, fenceImageAlt(validated, image.field)));
      continue;
    }
    imagesOk = false;
    const where = { file, ...at, component: validated.name, field: image.field, ...aboutAsset(image.value) };
    diagnostics.push(makeDiagnostic({ code: found.code, ...where, message: found.message, fix: found.fix }));
  }
  return { images, imagesOk };
}

// Images of site blocks, image fields and images inside field text: checked and described
// exactly like body images (so they count in `images` and `media`, and publication uploads
// their variants). Then an image field's <figure> gets the <img> and the caption (the
// Markdown image title, as text); an image inside text gets the properties of its <img>.
export async function placeSiteImages(facts: PageImageFacts, siteImages: SiteBlockImage[]): Promise<void> {
  const { report } = facts;
  for (const siteImage of siteImages) {
    const { image, component, field } = siteImage;
    const extra = { component, field, ...aboutAsset(image.url) };
    const found = await lookUpImage(facts, image.url, { at: startOf(image) });
    if (!found.ok) {
      report(found.code, startOf(image), found.message, found.fix, extra);
      continue;
    }
    const written = markdownAlt(image.alt);
    const alt = found.altFor(written);
    if (alt.missing) {
      report('CONTENT_IMAGE_ALT_MISSING', startOf(image), ALT_MISSING.message, alt.fix ?? ALT_MISSING.fix, extra);
    }
    fillSiteImage(siteImage, placedImage(found, written), alt.text);
  }
}

function fillSiteImage({ kind, element, image }: SiteBlockImage, picture: PlacedImage, alt: string): void {
  if (kind === 'inline') {
    fillImage(element, picture, alt);
    return;
  }
  const img = imageElement(picture, alt);
  const caption: Element | null = image.title
    ? { type: 'element', tagName: 'figcaption', properties: {}, children: [{ type: 'text', value: image.title }] }
    : null;
  element.children = caption ? [img, caption] : [img];
}
