// The sources of a combined content root put into their places (snapshots.ts resolveContentRoot): each below its ID.
// A working folder is copied, since it changes. A selected snapshot does not: a publication reads it where it is
// (shared/mounts.ts); the read-only commands, which list the folders of the root themselves, get a link for each file.
import path from 'node:path';
import { checkSnapshotDocumentRoots, type DocumentRoots } from '../collections/document-roots.js';

import { linkTree } from '../shared/copy-tree.js';
import type { SourceConfig } from './config.js';
import { notSynced } from './content-root.js';
import type { MappedRoot } from './mappings.js';
import type { PinnedPages } from './pinned-pages.js';
import { type NotReread, notRereadItems } from './scoped.js';
import { documentPageIds } from './snapshot-manifest.js';
import {
  type Selection,
  type SourceSite,
  compare,
  isWorkingFolder,
  readManifest,
  readSelection,
  snapshotDir,
  snapshotFilesDir,
} from './snapshot-records.js';

/** What the sources gave the root: those that are in it, their mapping rules, and the pages a sync did not read. */
export interface PlacedSources {
  included: SourceConfig[];
  mapped: MappedRoot[];
  notReread: NotReread[];
}

/** Where the sources are put, and how a snapshot gets there. */
export interface Placing {
  documentRoots?: DocumentRoots | undefined;
  root: string;
  pinned: PinnedPages;
  /** Snapshots are mounted; false: a link for each of their files. */
  readInPlace: boolean;
}

/** The selected snapshot of a source at `target`, with its rules and the items its sync kept without reading. */
async function placeSnapshot(
  site: SourceSite,
  { source, selection }: { source: SourceConfig; selection: Selection },
  { root, pinned, readInPlace, documentRoots }: Placing,
): Promise<{ mapped: MappedRoot; notReread: NotReread[] }> {
  const target = path.join(root, source.id);
  const manifest = await readManifest(site, source.id, selection.snapshot);
  checkSnapshotDocumentRoots(source.id, manifest.files, documentRoots?.get(source.id) ?? []);
  const files = snapshotFilesDir(site, source.id, selection.snapshot);
  if (readInPlace) await pinned.mountSnapshot(files, target, manifest);
  else pinned.addTree(target, await linkTree(files, target));
  const rules = manifest.mappings ?? [];
  const mapped = { prefix: `${source.id}/`, source: source.id, rules, pageIds: documentPageIds(manifest) };
  const folder = snapshotDir(site, source.id, selection.snapshot);
  return { mapped, notReread: await notRereadItems(source.id, folder, manifest, selection) };
}

/**
 * Every source in the order of their IDs. A source without a selected snapshot stops it (SOURCE_NOT_SYNCED), unless it
 * is disabled: then it is left out.
 */
export async function placeSources(site: SourceSite, placing: Placing): Promise<PlacedSources> {
  const placed: PlacedSources = { included: [], mapped: [], notReread: [] };
  for (const source of [...site.sources].sort((a, b) => compare(a.id, b.id))) {
    if (isWorkingFolder(source)) {
      placed.mapped.push({ prefix: `${source.id}/`, source: source.id, rules: source.mappings ?? [] });
      await placing.pinned.addFolder(source, path.join(placing.root, source.id), placing.documentRoots?.get(source.id));
      placed.included.push(source);
      continue;
    }
    const selection = await readSelection(site, source.id);
    if (!selection && source.enabled) throw notSynced(source);
    if (!selection) continue;
    const snapshot = await placeSnapshot(site, { source, selection }, placing);
    placed.mapped.push(snapshot.mapped);
    placed.notReread.push(...snapshot.notReread);
    placed.included.push(source);
  }
  return placed;
}
