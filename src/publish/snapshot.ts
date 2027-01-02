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
// A content root nobody changes, the selected snapshot of a source, is not copied: the private directory holds one
// link to it (shared/mounts.ts) and it is read where it is. Its paths are those of a copy.
//
// Images: a publish media provider over the copy generates every
// variant; only variant bytes are uploaded, never the original file.
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import type { Diagnostic } from '../content/diagnostics.js';
import { type PageResult, type SiteResult, buildSite } from '../content/index.js';
import type { BlockPack } from '../content/pack.js';
import type { PageMapper } from '../content/page-mapping.js';
import { isInside } from '../content/local-path.js';
import { LOCAL_REFERENCE_ASSETS } from '../content/reference-resolve.js';
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import type { PageImageSetting } from '@foliwake/release-formats/site-config';
import type { TemplateRegistry } from '@foliwake/release-formats/templates';
import { bindingsCacheContext } from '../bindings/records.js';
import { digestRecord } from '../shared/canonical.js';
import type { PageEvidence } from '../bindings/evidence.js';
import type { EntityBinder } from '../collections/entity-binder.js';
import { currentVersions, type PageEntities } from '../collections/page-entities.js';
import type { CompiledReferences } from './compilation-code.js';
import { type PublishMediaProvider, createPublishMediaProvider } from '../media/index.js';
import { type KnownFiles, knownReading } from '../content/known-files.js';
import { pageCacheIn } from '../content/page-cache.js';
import { type DataSettings, dataCacheContext } from '../files/kinds.js';
import type { BlobLookup } from '../files/pointed.js';
import { type PublishDataProvider, createPublishDataProvider } from '../files/publish-provider.js';
import { imageLimitsOf } from '../files/size-limits.js';
import type { ImageLoading, ImageResize } from '../media/resize.js';
import { phase } from '../observability/timings.js';
import { UnreadableTree, copyTree, isOutOfHandles } from '../shared/copy-tree.js';
import { hasMounts, mountFolder } from '../shared/mounts.js';
import { type PinFolder, createOwnFolder, createPin } from '../shared/pins.js';
import { PublishError } from './errors.js';
import { type ContentEntry, type KeyPrefix, PREVIEW_PREFIX } from './records.js';
import type { PinnedAssets } from './pinned-assets.js';
import { type SnapshotContext, prepareEntry } from './snapshot-entry.js';

/** A pinned file an upload streams from: its path, size and SHA-256 (hex), hashed when the pin read it. */
export interface UploadFile {
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * One create-only upload a prepared entry needs: bytes in memory (body blob, image variant, Markdown), or a pinned
 * data file streamed from disk (src/publish/upload-files.ts).
 */
export type Upload = { key: string; contentType: string } & (
  { bytes: Buffer; file?: undefined } | { file: UploadFile; bytes?: undefined }
);

/** The entities a pin compiles pages with (structured-content.md §4.4), and the binder of their bindings. */
export interface CompiledEntities {
  pageEntities: PageEntities;
  binder: EntityBinder;
  /** A reviewed publication: page ID → the entities its reviewed entry is bound to (reference-resolve.ts). */
  pinned?: ReadonlyMap<string, PageEntities>;
}

/** A page result turned into a content entry, with its uploads. */
export interface PreparedEntry {
  path: string;
  entry: ContentEntry;
  uploads: Upload[];
  htmlContract: number;
  /** A page with a binding: what its uses were validated under (src/bindings/evidence.ts). */
  evidence?: PageEvidence;
  /** Warnings about blocks the page shows as text (unread-block-warnings.ts); absent when there are none. */
  unreadBlocks?: Diagnostic[];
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
  /**
   * F2: the folder of pins of an immutable content root (selected snapshots), in the site's state: the root is
   * mounted in a pin there and read where it is. A root inside it is a pin already; its maker removes it. null: a
   * folder that may change, copied into the system temp folder.
   */
  pinWithLinks?: string | null | undefined;
  /** What is known of an immutable root's files (content/known-files.ts); null or absent: its folders are listed. */
  known?: KnownFiles | null | undefined;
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
  /** The site's data setting (src/sites/file-settings.ts): data links get hashed addresses; absent: none. */
  data?: DataSettings | null | undefined;
  /** Where a pointer's blob is looked for: the site's store (file-layer §4); absent: every pointer is refused. */
  blobs?: BlobLookup | undefined;
  /** The media catalog of the site (pinned-assets.ts); absent: a page that names an item of it is an error. */
  assets?: PinnedAssets | undefined;
  /**
   * The code release content is compiled against and
   * its block definitions (null: it defines none). Pages using site blocks are
   * read against these definitions — never the working directory's — and
   * record the signatures and this code release in their metadata. Pages are
   * checked against its template registry (null: it has none) the same way, and read with the
   * default dialect of its site.yaml (null or absent: no default), and get a page image as its
   * `pageImage` says (null or absent: only one they name).
   */
  compilation: {
    codeRelease: string;
    pack: BlockPack | null;
    templates: TemplateRegistry | null;
    authoring?: string | null;
    pageImage?: PageImageSetting | null;
    /** The right of closed blocks (absent: pages with marks are errors). */
    readers?: ReadersSetting | undefined;
    /** The `links.external` globs of its site.yaml (buildSite `externalLinks`). */
    externalLinks?: readonly string[];
    references?: CompiledReferences;
    /** The collections of that code, derived for it, and the binder of the pages that reference them. */
    entities?: CompiledEntities;
  };
}

/** The cache of catalog originals beside it, private to the server like the whole state directory. */
export function originalsCacheDirOf(dbPath: string | undefined): string | undefined {
  const media = mediaCacheDirOf(dbPath);
  return media === undefined ? undefined : path.join(path.dirname(media), 'originals');
}

/** The variant cache of the state directory holding `dbPath` (none for an in-memory database). */
export function mediaCacheDirOf(dbPath: string | undefined): string | undefined {
  return dbPath === undefined || dbPath === ':memory:'
    ? undefined
    : path.join(path.dirname(path.resolve(dbPath)), 'cache', 'media');
}

export interface PinnedSnapshot {
  dir: string;
  site: SiteResult;
  mediaRead: string[];
  prepareEntry(page: PageResult): Promise<PreparedEntry>;
  dispose(): Promise<void>;
}

// Soft checks for the preview (src/content/block-problems.ts); live is compiled strictly.
function siteBlocksOf(compilation: PinSnapshotOptions['compilation'], keyPrefix: KeyPrefix) {
  const soft = keyPrefix === PREVIEW_PREFIX;
  if (compilation.pack) return { pack: compilation.pack, soft };
  const problem = `The page uses site blocks, but code release ${compilation.codeRelease} defines none; promote code that defines them first.`;
  return { pack: null, problem, soft };
}

// The pages a pin does not render (their front matter, for the site checks) from the page cache, by code release.
function pinPageCache(stateDir: string | undefined, options: PinSnapshotOptions) {
  const { compilation, keyPrefix = '', data } = options;
  if (stateDir === undefined) return null;
  const context = { codeRelease: compilation.codeRelease, keyPrefix, ...dataCacheContext(data) };
  return pageCacheIn(stateDir, 'pin', { ...context, ...entitiesCacheContext(compilation.entities) });
}

// The versions pages are compiled with, for the page cache: the current ones, and those pinned per reviewed page.
function entitiesCacheContext(entities: CompiledEntities | undefined) {
  if (entities === undefined) return {};
  const context = bindingsCacheContext({ entities: currentVersions(entities.pageEntities)! });
  if (entities.pinned === undefined) return context;
  const pinned = Object.fromEntries([...entities.pinned].map(([page, own]) => [page, currentVersions(own)]));
  return { ...context, pinned: digestRecord(pinned) };
}

// The reference tables of the code, and its collections when the pin resolves entities.
function referencesWith(compilation: PinSnapshotOptions['compilation']) {
  const { references, entities } = compilation;
  if (entities === undefined) return references;
  const pinned = entities.pinned === undefined ? {} : { pinned: entities.pinned };
  return { tables: null, assets: LOCAL_REFERENCE_ASSETS, ...references, entities: entities.pageEntities, ...pinned };
}

// What the pages of a pin are compiled with: the code release's blocks, templates and references, and its page cache.
function compiledWith(options: PinSnapshotOptions) {
  const { compilation, keyPrefix = '', pageCacheStateDir } = options;
  return {
    siteBlocks: siteBlocksOf(compilation, keyPrefix),
    pageCache: pinPageCache(pageCacheStateDir, options),
    templates: compilation.templates,
    references: referencesWith(compilation),
    authoringDefault: compilation.authoring ?? null,
    pageImage: compilation.pageImage ?? null,
    readers: compilation.readers,
    externalLinks: compilation.externalLinks,
  };
}

/** The state directory holding `dbPath` (none for an in-memory database): where the page cache is. */
export function pageCacheStateDirOf(dbPath: string | undefined): string | undefined {
  return dbPath === undefined || dbPath === ':memory:' ? undefined : path.dirname(path.resolve(dbPath));
}

/** The content as an operation reads it: nobody else writes below `root`, which is below `dir`. */
interface Pin {
  dir: string;
  root: string;
  remove(): Promise<void>;
}

/**
 * The pin's private directory: for an immutable content root (a mount) in the folder of pins, in the site's state;
 * for a copy a folder of its own in the system's folder for temporary files.
 */
const pinDirectory = (pinWithLinks: string | null): Promise<PinFolder> =>
  pinWithLinks === null ? createOwnFolder('content-snapshot-') : createPin(pinWithLinks, 'content-snapshot-');

/**
 * The name of the pinned root below its directory: that of the content folder below `cwd`. A root that the state
 * directory holds is `content`: its own path differs from one snapshot to the next, and with it the file every
 * diagnostic names and every key of the page cache would.
 */
function pinnedName({ cwd, contentRoot, pinWithLinks = null }: PinSnapshotOptions): string {
  const relative = path.relative(cwd, contentRoot);
  const isBelow = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  return isBelow && pinWithLinks === null ? relative : 'content';
}

/**
 * Whether the content root is a pin already: where pins are made there is nothing but private directories, each of one
 * operation (sources/snapshots.ts resolveContentRoot, a site with several sources). So is a root that holds mounts of
 * this process: they are only made in such a directory, and a copy of it would leave them out.
 */
const isPinned = ({ contentRoot, pinWithLinks = null }: PinSnapshotOptions): boolean =>
  (pinWithLinks !== null && isInside(pinWithLinks, contentRoot)) || hasMounts(contentRoot);

const CONTENT_MISSING =
  'The content folder, or a part of it, is gone or cannot be read, so its pages could not be taken. Put it back or ' +
  'let the account that runs Foliwake read it, then try again. ' +
  'Nothing was changed.';

// Never an empty or partial copy in its place: the pages that lack would leave the preview.
function contentMissing(cause: unknown): never {
  if (isOutOfHandles(cause)) throw cause;
  throw new PublishError('PUBLISH_CONTENT_MISSING', CONTENT_MISSING, { cause });
}

// The content root copied, or mounted when nobody changes it, in a pin directory of its own; one that is a pin is
// read where it is, and whoever made it removes it.
async function pinContentRoot(options: PinSnapshotOptions): Promise<Pin> {
  const { contentRoot, pinWithLinks = null } = options;
  const from = await realpath(contentRoot).catch(contentMissing);
  if (isPinned(options)) return { dir: path.dirname(contentRoot), root: contentRoot, remove: async () => {} };
  const { dir, remove } = await pinDirectory(pinWithLinks);
  const root = path.join(dir, pinnedName(options));
  const place: (from: string, to: string) => Promise<unknown> = pinWithLinks ? mountFolder : copyTree;
  try {
    await phase('content.copy', () => place(from, root));
  } catch (error) {
    await remove();
    if (error instanceof UnreadableTree) contentMissing(error);
    throw error;
  }
  return { dir, root, remove };
}

// The image variants of the pinned root; `mediaRead` lists the sources whose bytes were read.
function pinnedMedia(snapshotRoot: string, options: PinSnapshotOptions, mediaRead: string[]) {
  const { mediaCacheDir, imageResize, data } = options;
  return createPublishMediaProvider({
    contentRoot: snapshotRoot,
    onRead: (source) => mediaRead.push(source),
    limits: imageLimitsOf(data),
    ...(mediaCacheDir === undefined ? {} : { cacheDir: mediaCacheDir }),
    ...(imageResize === undefined ? {} : { resize: imageResize }),
  });
}

// Site-wide index checks (ids, paths, link targets) use every page's front
// matter; only the selected pages are rendered and only their media read.
function buildPinnedSite(dir: string, snapshotRoot: string, pinned: PinnedFiles, options: PinSnapshotOptions) {
  const { pageIds, sourceRoots = null, mapper = null, imageLoading, data = null } = options;
  const selected = pageIds ? new Set(pageIds) : null;
  return phase('content.render', () =>
    buildSite({
      cwd: dir,
      contentRoot: snapshotRoot,
      media: pinned.media,
      renderPages: selected ? ({ id }) => id !== null && selected.has(id) : undefined,
      ...compiledWith(options),
      ...knownReading(snapshotRoot, options.known),
      mapper,
      sourceRoots,
      ...(imageLoading === undefined ? {} : { imageLoading }),
      ...(options.assets === undefined ? {} : { assets: options.assets(pinned.media) }),
      ...(data === null || pinned.data === null ? {} : { data, dataProvider: pinned.data }),
    }),
  );
}

/** The providers of a pin's files: image variants, and data files on a site with the `data` setting. */
interface PinnedFiles {
  media: PublishMediaProvider;
  data: PublishDataProvider | null;
}

function pinnedData(snapshotRoot: string, options: PinSnapshotOptions): PublishDataProvider | null {
  const { data: settings, blobs } = options;
  return settings ? createPublishDataProvider({ contentRoot: snapshotRoot, settings, blobs }) : null;
}

// The snapshot's site and the helpers bound to it.
async function snapshotOver(pin: Pin, options: PinSnapshotOptions): Promise<PinnedSnapshot> {
  const { dir, root: snapshotRoot } = pin;
  const mediaRead: string[] = []; // content-root-relative sources whose bytes were read
  const media = pinnedMedia(snapshotRoot, options, mediaRead);
  const data = pinnedData(snapshotRoot, options);
  const site = await buildPinnedSite(dir, snapshotRoot, { media, data }, options);
  const context: SnapshotContext = {
    snapshotRoot,
    keyPrefix: options.keyPrefix ?? '',
    sourceRoots: options.sourceRoots ?? null,
    compilation: options.compilation,
    imageResize: options.imageResize,
    media,
    artifacts: new Map(media.artifacts().map((artifact) => [artifact.key, artifact])),
    referenceReads: new Map(),
    data,
  };
  return {
    dir,
    site,
    mediaRead,
    prepareEntry: (page) => prepareEntry(context, page),
    dispose: () => pin.remove(),
  };
}

/**
 * Copies the content root (pinContentRoot) and builds the site from the copy with published
 * media URLs. Returns helpers bound to the snapshot; call `dispose()`.
 *
 * `pageIds` null renders every page. `keyPrefix` prefixes body blob and
 * Markdown keys ('preview/' for the preview channel); media keys are shared and carry none. `afterPin` runs after the
 * copy is complete and before anything is rendered (tests).
 */
export async function pinSnapshot(options: PinSnapshotOptions): Promise<PinnedSnapshot> {
  const pin = await pinContentRoot(options);
  try {
    if (typeof options.afterPin === 'function') await options.afterPin();
    return await snapshotOver(pin, options);
  } catch (error) {
    await pin.remove();
    throw error;
  }
}
