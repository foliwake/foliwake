// The entry of one pinned page (snapshot.ts): its body blob, its media keys and uploads (image variants and
// inline reference images), its metadata and its source digest, all from the pinned copy.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { PageEvidence } from '../bindings/evidence.js';
import { assetBinding } from '../catalog/index.js';
import { problemsRecord } from '../content/block-problems.js';
import type { PageResult } from '../content/index.js';
import { type CompiledReferences, type ReferenceMediaUpload, referenceMediaUploads } from './compilation-code.js';
import type { MediaArtifact, PublishMediaProvider } from '../media/index.js';
import type { ImageResize } from '../media/resize.js';
import { VECTOR_EXTENSION } from '../media/vector.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { pageInputDigest } from '../shared/page-inputs.js';
import {
  type ContentEntry,
  type ContentEntryMetadata,
  type KeyPrefix,
  HTML_TYPE,
  MARKDOWN_MAX_BYTES,
  MARKDOWN_TYPE,
  PREVIEW_PREFIX,
  blobKey,
  markdownKey,
} from './records.js';
import type { PinSnapshotOptions, PreparedEntry, Upload } from './snapshot.js';
import { readPageDataInputs } from '../content/page-data-inputs.js';
import type { PublishDataProvider } from '../files/publish-provider.js';
import { catalogFilesOf } from './catalog-files.js';
import { type EntryData, entryDataOf } from './entry-data.js';

// Which code a page depends on goes into its entry, so a review on other code is detectable.
// A page with neither site blocks, a template nor inline references gets nothing, and so keeps its digest.
function codeProvenance(
  page: PageResult,
  codeRelease: string,
): Pick<ContentEntry['metadata'], 'blocks' | 'references' | 'compiled_with'> {
  const references = page.references ? { references: { ...page.references.tables } } : {};
  if (Object.keys(page.siteBlocks).length > 0) {
    return { blocks: { ...page.siteBlocks }, ...references, compiled_with: codeRelease };
  }
  if (page.template || page.references || page.entities) return { ...references, compiled_with: codeRelease };
  return {};
}

// Inline reference images (content-components.md §3.7) and the code pictures of entities (structured-content.md
// §5.3): the code release's own files, copied create-only to the media bus at their content address, listed in
// `media` like any image of the page.
async function pageReferenceUploads(
  page: PageResult,
  references: CompiledReferences | undefined,
  readOnce: Map<string, Promise<Buffer>>,
): Promise<ReferenceMediaUpload[]> {
  const images = [...new Set([...(page.references?.images ?? []), ...(page.entities?.pictures ?? [])])].sort();
  if (!references) {
    if (images.length > 0) {
      throw new Error(`snapshot: page ${page.source} shows reference images without compilation references`);
    }
    return [];
  }
  return referenceMediaUploads(images, references, readOnce);
}

// Page fields and the page image only on pages that have them, so other entries keep their digests.
function pageFieldsRecord(page: PageResult): Pick<ContentEntry['metadata'], 'fields' | 'image' | 'image_srcset'> {
  return {
    ...(page.fields ? { fields: page.fields } : {}),
    ...(page.image ? { image: page.image } : {}),
    ...(page.imageSrcset ? { image_srcset: page.imageSrcset } : {}),
  };
}

// Every entry records its effective dialect, null for none.
function dialectRecord(page: PageResult): Pick<ContentEntry['metadata'], 'authoring'> {
  return { authoring: page.authoring ?? null };
}

// An image path relative to its page's source root (combined layout only).
function digestImagePath(sourceRoots: readonly string[] | null, pageSource: string, imagePath: string): string {
  if (!sourceRoots) return imagePath;
  const owner = sourceRoots.find((id) => pageSource.startsWith(`${id}/`));
  return owner && imagePath.startsWith(`${owner}/`) ? imagePath.slice(owner.length + 1) : imagePath;
}

/** What a pinned snapshot prepares its entries with. */
export interface SnapshotContext {
  snapshotRoot: string;
  keyPrefix: KeyPrefix;
  sourceRoots: readonly string[] | null;
  compilation: PinSnapshotOptions['compilation'];
  imageResize: ImageResize | undefined;
  media: PublishMediaProvider;
  /** The generated image variants, by store key. */
  artifacts: Map<string, MediaArtifact>;
  /** Release file → its bytes, read once per snapshot. */
  referenceReads: Map<string, Promise<Buffer>>;
  /** The data files the pages link (a site with the `data` setting); null: none. */
  data: PublishDataProvider | null;
}

// The page's Markdown, every referenced original image and every data input (shared/page-inputs.js), so an
// image-only or data-only edit changes the digest.
async function sourceDigestOf(context: SnapshotContext, page: PageResult, sourceBytes: Buffer) {
  const { snapshotRoot, sourceRoots } = context;
  const images: Array<{ path: string; bytes: Buffer }> = [];
  for (const imagePath of page.images ?? []) {
    const bytes = await readFile(path.join(snapshotRoot, ...imagePath.split('/')));
    images.push({ path: digestImagePath(sourceRoots, page.source, imagePath), bytes });
  }
  const rename = (file: string) => digestImagePath(sourceRoots, page.source, file);
  const data = await readPageDataInputs(snapshotRoot, page.data, rename);
  const assets = page.assets?.items;
  return pageInputDigest({ markdownBytes: sourceBytes, images, mapped: page.mapped, data, assets });
}

// The page's media keys (image variants and inline reference images) and their uploads.
async function mediaUploadsOf(context: SnapshotContext, page: PageResult) {
  const { media, artifacts, compilation, referenceReads } = context;
  const referenceUploads = await pageReferenceUploads(page, compilation.references, referenceReads);
  const variantKeys = new Set(page.media.map((m) => media.keyForUrl(m.url)));
  const referenceKeys = referenceUploads.map((upload) => upload.key);
  const mediaKeys = [...new Set([...variantKeys, ...referenceKeys])].sort();
  const referenceByKey = new Map(referenceUploads.map((upload) => [upload.key, upload]));
  const uploads: Upload[] = [];
  for (const key of mediaKeys) {
    const artifact = variantKeys.has(key) ? artifacts.get(key) : referenceByKey.get(key);
    if (!artifact) throw new Error(`snapshot: variant ${key} has no generated bytes`);
    uploads.push({ key, bytes: artifact.bytes, contentType: artifact.contentType });
  }
  return { mediaKeys, uploads };
}

// Preview Markdown URLs: the exact pinned Markdown bytes this render read
// (Git Markdown, or the connector Markdown of Drupal / Google Docs), stored
// content-addressed for the preview channel only. Live entries never carry it.
function previewMarkdownOf(keyPrefix: KeyPrefix, sourceBytes: Buffer): Digest | null {
  return keyPrefix === PREVIEW_PREFIX && sourceBytes.length <= MARKDOWN_MAX_BYTES ? digestBytes(sourceBytes) : null;
}

// Only where a CDN resizes this page's images: the origin of its srcset URLs (preview serves them as /media/…). A page
// whose pictures are all SVG has no such URL.
function imageCdnRecord(
  { media }: PageResult,
  resize: ImageResize | undefined,
): Pick<ContentEntryMetadata, 'image_cdn'> {
  const isResized = resize?.by === 'cdn' && media.some(({ url }) => !url.endsWith(VECTOR_EXTENSION));
  return isResized ? { image_cdn: resize.cdnBase } : {};
}

// `lang` only when the page declares one, so existing entries keep their digests.
// `template`, `blocks` and `compiled_with` only on pages using them, so other entries keep their digests.
function entryMetadataOf(context: SnapshotContext, page: PageResult): ContentEntry['metadata'] {
  const { compilation, imageResize } = context;
  return {
    title: page.title,
    description: page.description ?? null,
    components: [...page.components],
    ...(page.lang ? { lang: page.lang } : {}),
    ...(page.template ? { template: page.template } : {}),
    ...pageFieldsRecord(page),
    ...codeProvenance(page, compilation.codeRelease),
    ...dialectRecord(page),
    ...problemsRecord(page.diagnostics),
    ...imageCdnRecord(page, imageResize),
  };
}

// The data keys join the image keys (sorted, once); a page without data keeps its list as it was.
function withDataKeys(mediaKeys: string[], dataKeys: readonly string[]): string[] {
  return dataKeys.length === 0 ? mediaKeys : [...new Set([...mediaKeys, ...dataKeys])].sort();
}

// The data files of the page's own source, and the files of the media catalog that it links.
function filesOfPage(context: SnapshotContext, page: PageResult): EntryData {
  const own = entryDataOf(page, context.data);
  const catalog = catalogFilesOf(page.assets);
  if (catalog.keys.length === 0) return own;
  const files = { ...own.metadata.files, ...catalog.files };
  return { metadata: { files }, keys: [...own.keys, ...catalog.keys], uploads: own.uploads };
}

/** The bindings of a page in every domain: its metadata, the uploads of its uses records, and its evidence. */
interface PageBindings {
  metadata: Pick<ContentEntry['metadata'], 'entities' | 'assets'>;
  uploads: Upload[];
  evidence: PageEvidence;
}

async function bindingsOfPage(context: SnapshotContext, page: PageResult, pageId: string): Promise<PageBindings> {
  const entities = await boundEntities(context, page, pageId);
  const assets = page.assets === undefined ? null : assetBinding(page.assets);
  return {
    metadata: {
      ...(entities ? { entities: entities.binding } : {}),
      ...(assets ? { assets: assets.binding } : {}),
    },
    uploads: [entities, assets].flatMap((bound) => (bound === null ? [] : [bound.upload])),
    evidence: { ...entities?.evidence, ...assets?.evidence },
  };
}

// The entity binding of a page that references entities (src/collections/entity-binder.ts); null without any.
async function boundEntities(context: SnapshotContext, page: PageResult, pageId: string) {
  if (page.entities === undefined) return null;
  const binder = context.compilation.entities?.binder;
  if (binder === undefined) throw new Error(`snapshot: page ${page.source} took entities without a binder`);
  return binder.bind(pageId, page.entities);
}

/** The full version of a page with closed blocks: its field of the entry, and its body; nothing on any other page. */
function fullVersionOf(
  { full }: PageResult,
  keyPrefix: KeyPrefix,
): { entry: Pick<ContentEntry, 'full'>; uploads: Upload[] } {
  if (full === undefined) return { entry: {}, uploads: [] };
  const upload = bodyUpload(full.body, keyPrefix);
  return { entry: { full: { right: full.right, body: upload.digest } }, uploads: [upload.item] };
}

/** A body to store at its address. */
function bodyUpload(html: string, keyPrefix: KeyPrefix): { digest: Digest; item: Upload } {
  const bytes = Buffer.from(html, 'utf8');
  const digest = digestBytes(bytes);
  return { digest, item: { key: `${keyPrefix}${blobKey(digest)}`, bytes, contentType: HTML_TYPE } };
}

/**
 * Prepared entry for one page result (must be error-free) plus the
 * uploads it needs: its body blob (both of a page with closed blocks), every image variant and every data
 * file it lists.
 * Bytes come from the snapshot only.
 */
export async function prepareEntry(context: SnapshotContext, page: PageResult): Promise<PreparedEntry> {
  // Callers pass rendered pages without errors: id and path are required
  // front matter and body is set. Checked so the types follow.
  const { id, path: pagePath, body: pageBody } = page;
  if (id === null || pagePath === null || pageBody === null) {
    throw new TypeError(`snapshot: page ${page.source} was not rendered`);
  }
  const { snapshotRoot, keyPrefix } = context;
  const sourceBytes = await readFile(path.join(snapshotRoot, ...page.source.split('/')));
  const body = bodyUpload(pageBody, keyPrefix);
  const full = fullVersionOf(page, keyPrefix);
  const images = await mediaUploadsOf(context, page);
  const data = filesOfPage(context, page);
  const bound = await bindingsOfPage(context, page, id);
  const uploads: Upload[] = [body.item, ...full.uploads];
  uploads.push(...images.uploads, ...data.uploads.filter((item) => !images.mediaKeys.includes(item.key)));
  uploads.push(...bound.uploads);
  const markdown = previewMarkdownOf(keyPrefix, sourceBytes);
  if (markdown !== null) uploads.push({ key: markdownKey(markdown), bytes: sourceBytes, contentType: MARKDOWN_TYPE });
  const entry: ContentEntry = {
    page_id: id,
    body: body.digest,
    ...full.entry,
    metadata: { ...entryMetadataOf(context, page), ...data.metadata, ...bound.metadata },
    media: withDataKeys(images.mediaKeys, data.keys),
    source_digest: await sourceDigestOf(context, page, sourceBytes),
    ...(markdown !== null ? { markdown } : {}),
  };
  const evidence = bound.uploads.length === 0 ? {} : { evidence: bound.evidence };
  return { path: pagePath, entry, uploads, htmlContract: page.htmlContract, ...evidence };
}
