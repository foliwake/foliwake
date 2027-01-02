// Pinning the content root and preparing its pages, moved from index.ts: the compilation inputs of a code
// release, the pinned copy of the working directory, the chosen pages (every page without errors, or the
// requested ones, which must all be valid) and their prepared entries (bodies and image variants).
import { reservedRedirects } from '../redirects/requests.js';
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import type { LeaksSecret } from '@foliwake/tabular-core';

import type { AssetReading } from '../catalog/index.js';
import { readCodeCollections } from '../collections/code-configs.js';
import { releasePictures } from '../collections/code-pictures.js';
import { entityBinder } from '../collections/entity-binder.js';
import { loadPageEntities, type PageEntities, withRemoved } from '../collections/page-entities.js';
import type { CodeCollections } from '../collections/site-code.js';
import { type PinnedVersions, pinnedEntities, VersionUnavailable } from '../collections/stored-versions.js';
import { reservedInputs, withReserved } from '../collections/reserved.js';
import {
  documentRootsBelow,
  documentRoots as rootsOfDocuments,
  reserveDocumentPages,
} from '../collections/document-roots.js';
import type { CollectionReading } from '../collections/reading.js';
import { readsDocuments, refuseOpenDocuments } from './document-collections.js';
import type { Diagnostic } from '../content/diagnostics.js';
import type { PageResult } from '../content/page.js';
import type { SkippedPage } from './db.js';
import type { PublishIntent } from './db.js';
import { dialectBasisOf } from './dialects.js';
import { deferToOperationEnd } from './operation-scope.js';
import { PublishError } from './errors.js';
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import type { PublisherCore } from './publisher-core.js';
import { boundCollectionNames, once, previousEntries } from './previous-entries.js';
import { type CodeReleaseId, codeReleaseKey, type KeyPrefix, optionalPropertyOf } from './records.js';
import {
  type PinSnapshotOptions,
  type PinnedSnapshot,
  type PreparedEntry,
  mediaCacheDirOf,
  originalsCacheDirOf,
  pageCacheStateDirOf,
  pinSnapshot,
} from './snapshot.js';
import { type ReviewedAssetUses, pinnedAssets } from './pinned-assets.js';
import type { PublisherSteps } from './step-types.js';
import { unreadBlocksOf } from './unread-block-warnings.js';
import * as timings from '../observability/timings.js';

/** Where the content root is and how its pages are pinned: fixed for one publisher. */
export type PinSettings = Pick<
  PinSnapshotOptions,
  | 'cwd'
  | 'contentRoot'
  | 'sourceRoots'
  | 'pinWithLinks'
  | 'known'
  | 'mapper'
  | 'imageResize'
  | 'imageLoading'
  | 'data'
  | 'blobs'
> & {
  /** The state database: its directory holds the media variant cache. */
  dbPath: string;
  /** How collections are read (site setting `collections`); absent or null: pages reference no entity. */
  collections?: CollectionReading | null;
  /** How the site's media catalog is read; absent or null: a page that names an item of it is an error. */
  assets?: AssetReading | null;
  /** The largest file that can be delivered; null or absent: any. */
  deliveryCeiling?: DeliveryCeiling | null;
};

/** The pages chosen for preparation (null: a requested page that cannot be), and the pages left out. */
interface Choice {
  chosen: Array<PageResult | null>;
  skipped: string[];
  skippedProblems: SkippedPage[];
}

// Every page without errors (preview default); the others are left out, with their errors.
function chooseValid(pages: readonly PageResult[]): Choice {
  const choice: Choice = { chosen: [], skipped: [], skippedProblems: [] };
  for (const page of pages) {
    if (page.id === null || page.body === null || page.diagnostics.some((d) => d.severity === 'error')) {
      choice.skipped.push(page.id ?? page.source);
      // Why, for the people who look at the preview (admin «left out»): its errors, with the file and the page.
      const errors = page.diagnostics
        .filter((d) => d.severity === 'error')
        .map((d) => ({ code: d.code, severity: d.severity, line: d.line, message: d.message, fix: d.fix }));
      const { title, lang, path } = page;
      choice.skippedProblems.push({ page: page.id, file: page.source, title, lang, path, diagnostics: errors });
      continue;
    }
    choice.chosen.push(page);
  }
  return choice;
}

/** The pages that have each of the requested IDs. */
function pagesByRequest(pages: readonly PageResult[], pageIds: readonly string[]) {
  const requested = new Map(pageIds.map((pageId): [string, PageResult[]] => [pageId, []]));
  for (const page of pages) {
    if (page.id !== null) requested.get(page.id)?.push(page);
  }
  return requested;
}

// The requested pages: each must exist once and be valid, or nothing is published.
function chooseRequested(pages: readonly PageResult[], pageIds: readonly string[]): Choice {
  const chosen: Array<PageResult | null> = [];
  const diagnostics: Diagnostic[] = [];
  const requested = pagesByRequest(pages, pageIds);
  for (const pageId of pageIds) {
    const matches = requested.get(pageId)!;
    if (matches.length === 0) {
      throw new PublishError('PUBLISH_PAGE_NOT_FOUND', `No source page with id "${pageId}" in the content folder.`);
    }
    for (const match of matches) diagnostics.push(...match.diagnostics);
    const [first] = matches;
    if (matches.length > 1 || first.diagnostics.some((d) => d.severity === 'error') || first.body === null) {
      chosen.push(null);
    } else {
      chosen.push(first);
    }
  }
  if (chosen.includes(null)) {
    throw new PublishError('PUBLISH_CONTENT_INVALID', 'Selected pages have content errors; nothing was published.', {
      diagnostics: diagnostics
        .filter((d) => d.severity === 'error')
        .concat(diagnostics.filter((d) => d.severity !== 'error')),
    });
  }
  return { chosen, skipped: [], skippedProblems: [] };
}

export type PinPrepareSteps = Pick<PublisherSteps, 'progress' | 'hook' | 'observeSnapshot' | 'askForFile'> &
  Pick<PublisherSteps, 'blocksOf' | 'templatesOf' | 'policyOf' | 'redirectsOf' | 'externalLinksOf' | 'referencesOf'> &
  Pick<PublisherSteps, 'deriveLookups'>;

/**
 * Whether the pinned copy stays until the operation ends: only when a prepared upload streams a data file from it
 * (src/publish/upload-files.ts) and the operation's scope is open. Without a scope such an upload has nothing to
 * read: refused here rather than failing later.
 */
function keepForUploads(intent: PublishIntent, snapshot: PinnedSnapshot, prepared: readonly PreparedEntry[]): boolean {
  if (!prepared.some((entry) => entry.uploads.some((upload) => upload.file !== undefined))) return false;
  if (deferToOperationEnd(intent.operation_id, () => snapshot.dispose())) return true;
  throw new Error(`operation ${intent.operation_id}: data files were prepared outside an operation scope`);
}

/**
 * The data setting of a pin with the collection inputs of the compilation code reserved (structured-content.md §5.3).
 * The record is read through the operation's record cache: a site without collections reads nothing more.
 */
async function reservedData(
  pin: Pick<PinSettings, 'data' | 'sourceRoots'>,
  site: CodeCollections | null,
  documentRoots: readonly string[],
  compilation: CodeReleaseId,
  steps: PinPrepareSteps,
) {
  if (!pin.data) return {};
  const reserved = reservedInputs(site, pin.sourceRoots ?? null);
  const paths = reservedRedirects(await steps.redirectsOf(compilation), pin.sourceRoots ?? null);
  return { data: withReserved(pin.data, [...reserved, ...paths], documentRoots) };
}

/** How the entities of a preparation are bound: by a preview, by live, or from versions pinned per page. */
export interface EntityMode {
  compilation: CodeReleaseId;
  keyPrefix: KeyPrefix;
  /**
   * Page ID → the versions it is built from: in a reviewed publication those its reviewed entry names
   * (src/collections/review-check.ts), in a migration preview its live versions that the new code can read
   * (collection-warnings.ts). A pinned page binds exactly what it is built from.
   */
  pinned?: ReadonlyMap<string, PinnedVersions> | undefined;
}

/** What a preparation is asked for. */
export interface PrepareOptions extends EntityMode {
  /** null: every page without errors (preview default). */
  pageIds: string[] | null;
  /** Only in a reviewed publication: what its pages showed of the media catalog, instead of the catalog of now. */
  reviewedAssets?: ReviewedAssetUses | undefined;
}

const PREVIEW_AGAIN = 'Preview the page again, review it, then publish. Nothing was published.';

/** No previous entries: a pinned page binds exactly what it is built from. */
const none = async () => new Map();

/** The entities each pinned page is built from: its stored versions. A version that cannot be read refuses. */
async function pinnedPages(
  store: PublisherCore['store'],
  site: CodeCollections,
  current: PageEntities,
  pins: ReadonlyMap<string, PinnedVersions>,
  leaksSecret: LeaksSecret,
): Promise<Map<string, PageEntities>> {
  const of = pinnedEntities(store, site, current, leaksSecret);
  const pinned = new Map<string, PageEntities>();
  try {
    for (const [pageId, versions] of pins) pinned.set(pageId, await of(versions));
  } catch (error) {
    if (!(error instanceof VersionUnavailable)) throw error;
    throw new PublishError('PUBLISH_BINDING_UNAVAILABLE', `${error.message}. ${PREVIEW_AGAIN}`);
  }
  return pinned;
}

/** The pictures of the compilation code's collections, from the files its record lists (code-pictures.ts). */
async function compilationPictures(readStoredRecord: PublisherCore['readStoredRecord'], compilation: CodeReleaseId) {
  const files = optionalPropertyOf(await readStoredRecord(codeReleaseKey(compilation)), 'files');
  const listed = files !== null && typeof files === 'object' && !Array.isArray(files) ? files : {};
  return releasePictures(listed as Readonly<Record<string, unknown>>);
}

/**
 * The entities pages are compiled with: each collection of the compilation code derived from its table
 * (structured-content.md §4.4), with the binder of the pages that reference them; with pins, the versions each
 * pinned page is built from (§6.7, §6.8). A page prepared again keeps its previous binding under the keep rule
 * (§6.4): the base preview's or live's entry, as the operation's channel says; a pinned page is built from its pins
 * instead. A collection the previous entries are bound to that the code no longer has is kept by name, so a
 * reference to it is an error (§6.8). Nothing on a site without the setting, or without collections either way.
 */
async function compiledEntities(
  core: Pick<PublisherCore, 'store' | 'readStoredRecord' | 'readRecord'>,
  site: CodeCollections | null,
  reading: CollectionReading | null | undefined,
  intent: PublishIntent,
  { compilation, keyPrefix, pinned: pins }: EntityMode,
) {
  if (!reading) return {};
  const previous = pins === undefined ? once(() => previousEntries(core.readRecord, intent, keyPrefix)) : none;
  // Live and preview bindings together, also when pins replace the previous entries (§6.8).
  const removed = removedCollections(site, await boundCollectionNames(core.readRecord, intent, keyPrefix));
  if ((site === null || site.collections.size === 0) && removed.length === 0) return {};
  // One reader per preparation, from the snapshots this operation pinned its pages with (structured-content.md §6.0).
  const tables = reading.tables(intent.inputs ?? null);
  const leaksSecret = await reading.secrets(); // resolved again for every preparation (§5.3)
  const pictures = await compilationPictures(core.readStoredRecord, compilation);
  const loaded = await loadPageEntities(site, tables, SHELL_LANG, leaksSecret, pictures);
  const pageEntities = withRemoved(loaded, removed, SHELL_LANG);
  if (pageEntities === null) return {};
  const pin = (map: ReadonlyMap<string, PinnedVersions>, at: CodeCollections) =>
    pinnedPages(core.store, at, pageEntities, map, leaksSecret);
  const pinned = pins === undefined || site === null ? undefined : await pin(pins, site);
  const binder = entityBinder({ store: core.store, entities: pageEntities, pinned, previous });
  return { entities: { pageEntities, binder, ...(pinned === undefined ? {} : { pinned }) } };
}

/** The bound collections `names` that the code `site` no longer has, sorted. */
function removedCollections(site: CodeCollections | null, names: Iterable<string>): string[] {
  return [...names].filter((name) => site?.collections.has(name) !== true).sort();
}

/** Binds the entities of the compilation code and keeps the inputs of its collections off the pages. */
async function collectionInputs(
  core: PublisherCore,
  settings: Pick<PinSettings, 'collections' | 'data' | 'mapper' | 'sourceRoots'>,
  steps: PinPrepareSteps,
  intent: PublishIntent,
  mode: EntityMode,
) {
  const { compilation } = mode;
  const { collections, data, mapper, sourceRoots } = settings;
  const isRead = collections || data || (await readsDocuments(core.readStoredRecord, compilation));
  const site = isRead ? await readCodeCollections(core.store, compilation, core.readStoredRecord) : null;
  await refuseOpenDocuments(site, collections, intent.inputs ?? null);
  const documentRoots = documentRootsBelow(rootsOfDocuments(site), sourceRoots ?? null);
  const reserved = await reservedData({ data, sourceRoots }, site, documentRoots, compilation, steps);
  const entities = await compiledEntities(core, site, collections, intent, mode);
  await steps.deriveLookups(intent, compilation, entities.entities?.pageEntities ?? null);
  const files = { ...reserved, mapper: reserveDocumentPages(mapper ?? null, documentRoots) };
  return { files, entities };
}

/** pinAndPrepare: the pinned content root's pages prepared against a code release. */
export function pinPrepare(core: PublisherCore, settings: PinSettings, steps: PinPrepareSteps) {
  const { db, store } = core;
  const { progress, hook, observeSnapshot } = steps;
  const { blocksOf, templatesOf, policyOf, externalLinksOf, referencesOf } = steps;
  const { dbPath, collections, assets, deliveryCeiling = null, ...pinOptions } = settings;
  const { sourceRoots } = pinOptions;
  const cacheDir = originalsCacheDirOf(dbPath);
  const catalog = { reading: assets, store, cacheDir, sourceRoots, deliveryCeiling, askForFile: steps.askForFile };

  // The entries of the chosen pages, prepared from the pinned copy, with build progress.
  async function prepareChosen(intent: PublishIntent, snapshot: PinnedSnapshot, chosen: Choice['chosen']) {
    progress(intent, 'preparing-images');
    const prepared: PreparedEntry[] = [];
    await timings.phase('entries.prepare', async () => {
      const pages = chosen.filter((page): page is PageResult => page !== null); // none left (checked above)
      progress(intent, 'building', { built: { done: 0, total: pages.length } });
      for (const page of pages) {
        prepared.push({ ...(await snapshot.prepareEntry(page)), ...unreadBlocksOf(page) });
        progress(intent, 'building', { built: { done: prepared.length, total: pages.length } });
      }
    });
    return prepared;
  }

  // Pins the working directory, validates the chosen pages and prepares their
  // entries (bodies + image variants, all from the pinned copy). `pageIds`
  // null = every page without errors (preview default). Prepared uploads hold
  // bodies and image variants in memory; data files stay in the pinned copy,
  // which is disposed when the operation ends (operation-scope.ts), or at once
  // when this fails or runs outside an operation.
  async function pinAndPrepare(
    intent: PublishIntent,
    { pageIds, reviewedAssets, ...mode }: PrepareOptions,
  ): Promise<{ prepared: PreparedEntry[]; skipped: string[]; skippedProblems: SkippedPage[]; sourcePages: string[] }> {
    const { keyPrefix, compilation } = mode;
    // Site block pages are compiled against this code release's definitions:
    // durable before anything is read or rendered, never changed afterwards.
    intent.compilation_code_release = compilation;
    db.saveIntentBody(intent);
    const pack = await blocksOf(compilation);
    const templates = await templatesOf(compilation);
    const [policy, externalLinks] = await Promise.all([policyOf(compilation), externalLinksOf(compilation)]);
    intent.compilation_policy = policy;
    const references = await referencesOf(compilation);
    const { files, entities } = await collectionInputs(core, { ...pinOptions, collections }, steps, intent, mode);
    const snapshot = await pinSnapshot({
      ...pinOptions,
      ...files,
      pageIds,
      keyPrefix,
      afterPin: () => hook('afterPin', intent),
      compilation: { codeRelease: compilation, pack, templates, ...policy, externalLinks, references, ...entities },
      assets: pinnedAssets(catalog, intent, reviewedAssets),
      mediaCacheDir: mediaCacheDirOf(dbPath),
      pageCacheStateDir: pageCacheStateDirOf(dbPath),
    });
    let kept = false;
    try {
      // Observation hook (tests): which pages were rendered and which media read.
      await observeSnapshot({
        rendered: snapshot.site.pages.filter((p) => p.body !== null).map((p) => p.id),
        mediaRead: [...snapshot.mediaRead],
      });
      const pages = snapshot.site.pages;
      const choice = pageIds === null ? chooseValid(pages) : chooseRequested(pages, pageIds);
      const prepared = await prepareChosen(intent, snapshot, choice.chosen);
      intent.dialect_basis = dialectBasisOf(snapshot.site.pages, policy.authoring);
      // Every page ID of the pinned content root (preview-preserve: a kept preview entry whose page is gone is not retained).
      const sourcePages = [...new Set(pages.map((p) => p.id).filter((id): id is string => id !== null))].sort();
      kept = keepForUploads(intent, snapshot, prepared);
      return { prepared, skipped: choice.skipped, skippedProblems: choice.skippedProblems, sourcePages };
    } finally {
      if (!kept) await snapshot.dispose();
    }
  }

  return { pinAndPrepare };
}
