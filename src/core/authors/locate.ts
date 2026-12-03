// Which page of a site a source document is (the one place an author's view reads the site's state: the
// selected snapshot of each source, by native ID). In Foliwake Cloud this is the state store's job; here it
// reads the snapshot manifests of the state folder. Read-only.
//
// A document a sync already read keeps its page ID. One no sync has seen yet gets the ID its first sync
// would give it (namespaced by source and native ID), marked provisional; every source that could hold it
// is a candidate, in the order of the site's settings, and the first that reads it wins.
import { namespacedPageId } from '../../sources/namespaced-id.js';
import type { SourceConfig } from '../../sources/config.js';
import { isWorkingFolder, readManifest, readSelection } from '../../sources/snapshots.js';

export interface ViewTarget {
  source: SourceConfig;
  pageId: string;
  /** Not synced yet: the page ID is the one its first sync would give it. */
  provisional: boolean;
}

/** The page ID a not yet synced document would get; `document` (once read) makes its readable head. */
export function provisionalPageId(sourceId: string, nativeId: string, document: string | null = null): string {
  return namespacedPageId(sourceId, nativeId, document === null ? nativeId : document.replace(/\.md$/, ''));
}

/** The page ID of `nativeId` in the source's selected snapshot, or null. */
async function syncedPageId(site: { stateDir: string }, source: SourceConfig, nativeId: string): Promise<string | null> {
  const selection = await readSelection(site, source.id);
  if (!selection) return null;
  const manifest = await readManifest(site, source.id, selection.snapshot);
  return manifest.items.find((item) => item.native_id === nativeId)?.page_id ?? null;
}

/** Every source that may hold the document, the ones that synced it first. */
export async function locateDocument(site: { stateDir: string; sources: readonly SourceConfig[] }, nativeId: string): Promise<ViewTarget[]> {
  const synced: ViewTarget[] = [];
  const others: ViewTarget[] = [];
  for (const source of site.sources) {
    if (!source.enabled || isWorkingFolder(source)) continue;
    const pageId = await syncedPageId(site, source, nativeId);
    if (pageId !== null) synced.push({ source, pageId, provisional: false });
    else others.push({ source, pageId: provisionalPageId(source.id, nativeId), provisional: true });
  }
  return [...synced, ...others];
}
