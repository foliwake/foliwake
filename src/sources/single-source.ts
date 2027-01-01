// The content root of a site with one source that keeps its layout (snapshots.ts resolveContentRoot): the folder
// itself, or the selected snapshot, with what its manifest knows of its files.
import path from 'node:path';
import {
  checkFolderDocumentRoots,
  checkSnapshotDocumentRoots,
  reserveDocumentPages,
} from '../collections/document-roots.js';

import type { KnownFiles } from '../content/known-files.js';
import type { SourceConfig } from './config.js';
import {
  type ContentRootOptions,
  type ResolvedContentRoot,
  checkFolderOwnership,
  noDispose,
  notSynced,
  readPublishedPages,
} from './content-root.js';
import { type IdentityState, verifyIdentity } from './identity.js';
import { pageMapperOf } from './mappings.js';
import { notRereadItems } from './scoped.js';
import { type SnapshotManifest, documentPageIds, manifestPages } from './snapshot-manifest.js';
import {
  type Selection,
  type SourceSite,
  isWorkingFolder,
  readManifest,
  readSelection,
  snapshotDir,
  snapshotFilesDir,
} from './snapshot-records.js';
import type { StaleSource } from './snapshot-status.js';
import { withStateLease } from './state-lease.js';
import { openWorkingFolder } from './working-folder.js';

/** What the content root of a site with one source is opened with. */
export interface SingleSource {
  documentRoots?: ContentRootOptions['documentRoots'];
  registry: ContentRootOptions['registry'];
  persistIdentity: boolean;
  reader: ContentRootOptions['publishedPages'];
  now: () => Date;
  before: IdentityState;
  stale: StaleSource[];
  /** Whether a publication is told what the manifest knows of the snapshot's files. */
  readInPlace: boolean;
}

/** What the manifest of a snapshot says of its pages (content/known-files.ts): the root is its files folder. */
function knownPages(manifest: Pick<SnapshotManifest, 'files'>): KnownFiles {
  const pages = manifestPages(manifest);
  return { pages: pages.map(([file]) => file), digests: new Map(pages) };
}

const ownsAll = (source: SourceConfig): boolean =>
  source.ownership.some((owned) => owned.kind === 'prefix' && owned.path === '/');

/** The folder of a working-folder source, read where it is. */
async function folderRoot(
  source: SourceConfig,
  { before, stale, documentRoots }: SingleSource,
): Promise<ResolvedContentRoot> {
  const root = await openWorkingFolder(source);
  const reserved = documentRoots?.get(source.id) ?? [];
  await checkFolderDocumentRoots(root, reserved);
  const own = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]);
  const mapper = reserveDocumentPages(own, reserved);
  if (!ownsAll(source)) await checkFolderOwnership(source, root, mapper);
  const place = { root, sourceRoots: null, layout: 'folder' as const, stale, notReread: [] };
  return { ...place, identity: before, provisional: false, pages: null, mapper, dispose: noDispose };
}

/** A single remote source binds at sync, but its pin still verifies (lost database, provenance, stale backup). */
async function verifiedIdentity(site: SourceSite, opened: SingleSource): Promise<IdentityState> {
  const { persistIdentity, reader, now, before } = opened;
  if (!persistIdentity) return before;
  let identity = before;
  const read = await readPublishedPages(site, reader);
  await withStateLease(site, 'verify content sources', now, async (db) => {
    identity = verifyIdentity(db, site.id, read, now, site.sources).state;
  });
  return identity;
}

/** The selected snapshot of a source as the content root: its files folder, which a publication mounts. */
async function snapshotRoot(
  site: SourceSite,
  source: SourceConfig,
  selection: Selection,
  opened: SingleSource,
): Promise<ResolvedContentRoot> {
  const identity = await verifiedIdentity(site, opened);
  const manifest = await readManifest(site, source.id, selection.snapshot);
  checkSnapshotDocumentRoots(source.id, manifest, opened.documentRoots?.get(source.id) ?? []);
  const folder = snapshotDir(site, source.id, selection.snapshot);
  const notReread = await notRereadItems(source.id, folder, manifest, selection);
  const mapped = { prefix: '', source: source.id, rules: manifest.mappings ?? [], pageIds: documentPageIds(manifest) };
  const pages = new Map(manifest.items.map((item) => [item.page_id, item.path]));
  const known = opened.readInPlace ? knownPages(manifest) : null;
  const root = snapshotFilesDir(site, source.id, selection.snapshot);
  const pinWithLinks = path.join(site.stateDir, 'tmp');
  const place = { root, sourceRoots: null, layout: 'snapshot' as const, pinWithLinks, known };
  const checked = { stale: opened.stale, notReread, identity, provisional: false, pages };
  return { ...place, ...checked, mapper: pageMapperOf([mapped]), dispose: noDispose };
}

/** The content root of a single source that preserves its layout (its folder or its selected snapshot), or null. */
export async function singleSourceRoot(
  site: SourceSite,
  source: SourceConfig,
  opened: SingleSource,
): Promise<ResolvedContentRoot | null> {
  if (isWorkingFolder(source)) return folderRoot(source, opened);
  if (opened.registry?.get(source.plugin)?.descriptor.capabilities.preservesLayout !== true) return null;
  const selection = await readSelection(site, source.id);
  if (!selection) throw notSynced(source);
  return snapshotRoot(site, source, selection, opened);
}
