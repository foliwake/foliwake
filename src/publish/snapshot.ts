// Pinned source snapshots (contract §3.1 source_digest, §6.1).
//
// Once per operation the content root is copied into a private temp
// directory. Everything after that (rendering, source digests, image
// variants) reads only the copy, so edits made while the operation runs
// cannot leak in: body text, variant bytes and media keys of one release all
// come from the same pinned version. Dotfiles and symbolic links are not
// copied (a symlinked image therefore reports CONTENT_IMAGE_NOT_FOUND in a
// publication even if it works locally).
//
// Images: a publish media provider over the copy generates every
// variant; only variant bytes are uploaded, never the original file.
import { problemsRecord } from '../content/block-problems.js';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type PageResult, type SiteResult, buildSite } from '../content/index.js';
import type { BlockPack } from '../content/pack.js';
import type { PageMapper } from '../content/page-mapping.js';
import type { TemplateRegistry } from '@foliwake/release-formats/templates';
import { type CompiledReferences, type ReferenceMediaUpload, referenceMediaUploads } from './compilation-code.js';
import { createPublishMediaProvider } from '../media/index.js';
import { pageCacheIn } from '../content/page-cache.js';
import type { ImageLoading, ImageResize } from '../media/resize.js';
import { digestBytes } from '../shared/canonical.js';
import { pageInputDigest } from '../shared/page-inputs.js';
import { phase } from '../observability/timings.js';
import { copyTree, linkTree } from '../shared/copy-tree.js';
import { type ContentEntry, type KeyPrefix, HTML_TYPE, MARKDOWN_MAX_BYTES, MARKDOWN_TYPE, PREVIEW_PREFIX, blobKey, markdownKey } from './records.js';

/** One create-only upload a prepared entry needs (body blob or image variant). */
export interface Upload {
  key: string;
  bytes: Buffer;
  contentType: string;
}

/** A page result turned into a content entry, with its uploads. */
export interface PreparedEntry {
  path: string;
  entry: ContentEntry;
  uploads: Upload[];
  htmlContract: number;
}

export interface PinSnapshotOptions {
  cwd: string;
  contentRoot: string;
  pageIds: string[] | null;
  keyPrefix?: KeyPrefix;
  afterPin?: (() => Promise<void>) | undefined;
  /**
   * Combined content root: the top-level directories that are
   * source roots. A page's source_digest then uses image paths relative to
   * its own source root, so it does not change when sources are added.
   * Absent (single root): unchanged behaviour.
   */
  sourceRoots?: readonly string[] | null | undefined;
  /** F2: a directory on the content root's file system where the pin is built with hard links (an immutable content root: selected snapshots); null: copied into the system temp folder. */
  pinWithLinks?: string | null | undefined;
  /** The path mappings of the content root's sources (buildSite `mapper`); absent: none. */
  mapper?: PageMapper | null | undefined;
  /** The site's variant cache (`<stateDir>/cache/media`); absent: every variant is encoded. */
  mediaCacheDir?: string | undefined;
  /** The site's state directory: unrendered pages come from its page cache (src/content/page-cache.ts); absent: none. */
  pageCacheStateDir?: string | undefined;
  /**
   * Who resizes images (src/media/resize.ts); absent: the engine. The body is
   * the same for both channels: with a CDN its srcset holds CDN URLs, recorded as
   * `metadata.image_cdn`, which the preview listener serves as the engine's own
   * (@foliwake/release-formats/media-urls).
   */
  imageResize?: ImageResize | undefined;
  /** How browsers load content images (site setting `media.loading`, src/media/resize.ts); absent: `lazy`. */
  imageLoading?: ImageLoading | undefined;
  /**
   * The code release content is compiled against and
   * its block definitions (null: it defines none). Pages using site blocks are
   * read against these definitions — never the working directory's — and
   * record the signatures and this code release in their metadata. Pages are
   * checked against its template registry (null: it has none) the same way, and read with the
   * default dialect of its site.yaml (null or absent: no default).
   */
  compilation: {
    codeRelease: string;
    pack: BlockPack | null;
    templates: TemplateRegistry | null;
    authoring?: string | null;
    /** The `links.external` globs of its site.yaml (buildSite `externalLinks`). */
    externalLinks?: readonly string[];
    references?: CompiledReferences;
  };
}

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
  if (page.template || page.references) return { ...references, compiled_with: codeRelease };
  return {};
}

// Inline reference images (content-components.md §3.7): the code release's own files, copied create-only to
// the media bus at their content address, listed in `media` like any image of the page.
async function pageReferenceUploads(
  page: PageResult,
  references: CompiledReferences | undefined,
  keyPrefix: string,
  readOnce: Map<string, Promise<Buffer>>,
): Promise<ReferenceMediaUpload[]> {
  const images = page.references?.images ?? [];
  if (!references) {
    if (images.length > 0) {
      throw new Error(`snapshot: page ${page.source} shows reference images without compilation references`);
    }
    return [];
  }
  return referenceMediaUploads(images, references, keyPrefix, readOnce);
}

// Page fields and the page image only on pages that have them, so other entries keep their digests.
function pageFieldsRecord(page: PageResult): Pick<ContentEntry['metadata'], 'fields' | 'image'> {
  return { ...(page.fields ? { fields: page.fields } : {}), ...(page.image ? { image: page.image } : {}) };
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

/** The variant cache of the state directory holding `dbPath` (none for an in-memory database). */
export function mediaCacheDirOf(dbPath: string | undefined): string | undefined {
  return dbPath === undefined || dbPath === ':memory:' ? undefined : path.join(path.dirname(path.resolve(dbPath)), 'cache', 'media');
}

export interface PinnedSnapshot {
  dir: string;
  site: SiteResult;
  mediaRead: string[];
  prepareEntry(page: PageResult): Promise<PreparedEntry>;
  readUpload(upload: Upload): Promise<Buffer>;
  dispose(): Promise<void>;
}

/**
 * Copies the content root and builds the site from the copy with published
 * media URLs. Returns helpers bound to the snapshot; call `dispose()`.
 *
 * @param {{cwd: string, contentRoot: string, pageIds: string[]|null, keyPrefix?: ''|'preview/',
 *          afterPin?: () => Promise<void>}} options
 *   `pageIds` null renders every page. `keyPrefix` prefixes body blob and
 *   media keys ('preview/' for the preview channel). `afterPin` runs after the
 *   copy is complete and before anything is rendered (tests).
 */
// Soft checks for the preview (src/content/block-problems.ts); live is compiled strictly.
function siteBlocksOf(compilation: PinSnapshotOptions['compilation'], keyPrefix: KeyPrefix) {
  const soft = keyPrefix === PREVIEW_PREFIX;
  if (compilation.pack) return { pack: compilation.pack, soft };
  const problem = `The page uses site blocks, but code release ${compilation.codeRelease} defines none; promote code that defines them first.`;
  return { pack: null, problem, soft };
}

// The pages a pin does not render (their front matter, for the site checks) from the page cache, by code release.
function pinPageCache(stateDir: string | undefined, compilation: PinSnapshotOptions['compilation'], keyPrefix: KeyPrefix) {
  if (stateDir === undefined) return null;
  return pageCacheIn(stateDir, 'pin', { codeRelease: compilation.codeRelease, keyPrefix });
}

// What the pages of a pin are compiled with: the code release's blocks, templates and references, and its page cache.
function compiledWith(
  compilation: PinSnapshotOptions['compilation'],
  keyPrefix: KeyPrefix,
  stateDir: string | undefined,
) {
  return {
    siteBlocks: siteBlocksOf(compilation, keyPrefix),
    pageCache: pinPageCache(stateDir, compilation, keyPrefix),
    templates: compilation.templates,
    references: compilation.references,
    authoringDefault: compilation.authoring ?? null,
    externalLinks: compilation.externalLinks,
  };
}

/** The state directory holding `dbPath` (none for an in-memory database): where the page cache is. */
export function pageCacheStateDirOf(dbPath: string | undefined): string | undefined {
  return dbPath === undefined || dbPath === ':memory:' ? undefined : path.dirname(path.resolve(dbPath));
}

/** The pin's private directory: beside an immutable content root (links), else in the system temp folder. */
async function pinDirectory(pinWithLinks: string | null): Promise<string> {
  if (pinWithLinks === null) return mkdtemp(path.join(os.tmpdir(), 'content-snapshot-'));
  await mkdir(pinWithLinks, { recursive: true });
  return mkdtemp(path.join(pinWithLinks, 'content-snapshot-'));
}

export async function pinSnapshot({ cwd, contentRoot, pageIds, keyPrefix = '', afterPin, sourceRoots = null, pinWithLinks = null, mapper = null, compilation, mediaCacheDir, pageCacheStateDir, imageResize, imageLoading }: PinSnapshotOptions): Promise<PinnedSnapshot> {
  const dir = await pinDirectory(pinWithLinks);
  try {
    let relative = path.relative(cwd, contentRoot);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) relative = 'content';
    const snapshotRoot = path.join(dir, relative);
    let realRoot: string | null = null;
    try {
      realRoot = await realpath(contentRoot);
    } catch {
      realRoot = null;
    }
    const pinnedRoot = realRoot;
    if (pinnedRoot) await phase('content.copy', () => (pinWithLinks ? linkTree : copyTree)(pinnedRoot, snapshotRoot));
    else await mkdir(snapshotRoot, { recursive: true });
    if (typeof afterPin === 'function') await afterPin();

    const mediaRead: string[] = []; // content-root-relative sources whose bytes were read
    const media = createPublishMediaProvider({
      contentRoot: snapshotRoot,
      keyPrefix,
      onRead: (source) => mediaRead.push(source),
      ...(mediaCacheDir === undefined ? {} : { cacheDir: mediaCacheDir }),
      ...(imageResize === undefined ? {} : { resize: imageResize }),
    });

    // Site-wide index checks (ids, paths, link targets) use every page's front
    // matter; only the selected pages are rendered and only their media read.
    const selected = pageIds ? new Set(pageIds) : null;
    const site = await phase('content.render', () =>
      buildSite({
        cwd: dir,
        contentRoot: snapshotRoot,
        media,
        renderPages: selected ? ({ id }) => id !== null && selected.has(id) : undefined,
        ...compiledWith(compilation, keyPrefix, pageCacheStateDir),
        mapper,
        sourceRoots,
        ...(imageLoading === undefined ? {} : { imageLoading }),
      }),
    );
    const artifacts = new Map(media.artifacts().map((artifact) => [artifact.key, artifact]));
    const referenceReads = new Map<string, Promise<Buffer>>(); // release file → its bytes, read once per snapshot

    return {
      dir,
      site,
      mediaRead,
      /**
       * Prepared entry for one page result (must be error-free) plus the
       * uploads it needs: its body blob and every image variant it lists.
       * Bytes come from the snapshot only.
       */
      async prepareEntry(page: PageResult): Promise<PreparedEntry> {
        // Callers pass rendered pages without errors: id and path are required
        // front matter and body is set. Checked so the types follow.
        const { id, path: pagePath, body: pageBody } = page;
        if (id === null || pagePath === null || pageBody === null) throw new TypeError(`snapshot: page ${page.source} was not rendered`);
        const sourceBytes = await readFile(path.join(snapshotRoot, ...page.source.split('/')));
        const images: Array<{ path: string; bytes: Buffer }> = [];
        for (const imagePath of page.images ?? []) {
          images.push({ path: digestImagePath(sourceRoots, page.source, imagePath), bytes: await readFile(path.join(snapshotRoot, ...imagePath.split('/'))) });
        }
        const bodyBytes = Buffer.from(pageBody, 'utf8');
        const body = digestBytes(bodyBytes);
        const referenceUploads = await pageReferenceUploads(page, compilation.references, keyPrefix, referenceReads);
        const variantKeys = new Set(page.media.map((m) => media.keyForUrl(m.url)));
        const referenceKeys = referenceUploads.map((upload) => upload.key);
        const mediaKeys = [...new Set([...variantKeys, ...referenceKeys])].sort();
        const uploads: Upload[] = [{ key: `${keyPrefix}${blobKey(body)}`, bytes: bodyBytes, contentType: HTML_TYPE }];
        const referenceByKey = new Map(referenceUploads.map((upload) => [upload.key, upload]));
        for (const key of mediaKeys) {
          const artifact = variantKeys.has(key) ? artifacts.get(key) : referenceByKey.get(key);
          if (!artifact) throw new Error(`snapshot: variant ${key} has no generated bytes`);
          uploads.push({ key, bytes: artifact.bytes, contentType: artifact.contentType });
        }
        // Preview Markdown URLs: the exact pinned Markdown bytes this render read
        // (Git Markdown, or the connector Markdown of Drupal / Google Docs), stored
        // content-addressed for the preview channel only. Live entries never carry it.
        const markdown = keyPrefix === PREVIEW_PREFIX && sourceBytes.length <= MARKDOWN_MAX_BYTES ? digestBytes(sourceBytes) : null;
        if (markdown !== null) uploads.push({ key: markdownKey(markdown), bytes: sourceBytes, contentType: MARKDOWN_TYPE });
        return {
          path: pagePath,
          entry: {
            page_id: id,
            body,
            // `lang` only when the page declares one, so existing entries keep their digests.
            // `template`, `blocks` and `compiled_with` only on pages using them, so other entries keep their digests.
            metadata: {
              title: page.title,
              description: page.description ?? null,
              components: [...page.components],
              ...(page.lang ? { lang: page.lang } : {}),
              ...(page.template ? { template: page.template } : {}),
              ...pageFieldsRecord(page),
              ...codeProvenance(page, compilation.codeRelease),
              ...dialectRecord(page),
              ...problemsRecord(page.diagnostics),
              // Only where a CDN resizes this page's images: the origin of its srcset URLs (preview serves them as /media/…).
              ...(imageResize?.by === 'cdn' && page.media.length > 0 ? { image_cdn: imageResize.cdnBase } : {}),
            },
            media: mediaKeys,
            // Markdown plus every referenced original image (shared/page-inputs.js),
            // so an image-only edit changes the digest.
            source_digest: pageInputDigest({ markdownBytes: sourceBytes, images, mapped: page.mapped }),
            ...(markdown !== null ? { markdown } : {}),
          },
          uploads,
          htmlContract: page.htmlContract,
        };
      },
      async readUpload(upload: Upload): Promise<Buffer> {
        return upload.bytes;
      },
      async dispose(): Promise<void> {
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
