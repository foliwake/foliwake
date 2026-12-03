// A live publication of pages that the latest sync kept without reading (a scoped listing, F1:
// ScanHandle.listed 'scope') reads them again by ID first, instead of refusing with
// SOURCE_PAGE_NOT_REREAD: "publish only what was read" still holds literally, the author just
// does not have to run the sync.
//
// Only sources whose plugin lists items by ID (capabilities.scopedListing): only those keep items
// unlisted. A Drupal scoped update keeps by revision and its integration decides itself. A sync that is not
// accepted changes nothing here: the pages stay unverified and the publication is refused as
// before, with the sync's own result in the source's status.
import type { CredentialProvider } from '../credentials/provider.js';
import { phase } from '../observability/timings.js';
import type { CredentialedSite } from '../sites/config.js';
import { syncSource } from '../sources/coordinator.js';
import { loadRegistry } from '../sources/registry.js';

type Registry = Awaited<ReturnType<typeof loadRegistry>>;
import type { NotReread } from '../sources/scoped.js';
import { type ContentRoot, liveSyncInputs } from './site-content.js';

/** How a publication syncs kept pages first: the credentials of the caller (null: the environment's). */
export interface PublishResync {
  credentials: CredentialProvider | null;
}

/** Per source: the native IDs of `pages` its latest sync kept unread (enabled sources whose plugin lists by ID). */
export function resyncGroups(notReread: readonly NotReread[], pages: readonly string[], sources: CredentialedSite['sources'], listsById: (plugin: string) => boolean): Map<string, string[]> {
  const wanted = new Set(pages);
  const fingerprinted = new Set(sources.filter((s) => s.enabled && listsById(s.plugin)).map((s) => s.id));
  const groups = new Map<string, string[]>();
  for (const page of notReread) {
    if (!wanted.has(page.page_id) || !fingerprinted.has(page.source)) continue;
    groups.set(page.source, [...(groups.get(page.source) ?? []), page.native_id]);
  }
  return groups;
}

/** Syncs each group by ID (a requested scope). One not accepted leaves its pages unverified. */
async function resyncSources(config: CredentialedSite, groups: ReadonlyMap<string, string[]>, resync: PublishResync, registry: Registry): Promise<void> {
  const credentials = resync.credentials ? { credentials: resync.credentials } : {};
  for (const [source, nativeIds] of groups) {
    const scope = { kind: 'items' as const, nativeIds };
    await syncSource(config, source, { registry, env: process.env, ...liveSyncInputs(config), waitForRunning: true, scope, ...credentials });
  }
}

/**
 * Opens the content; when pages to publish were kept unread, closes it, syncs them by ID and opens
 * it again (the refusal of pages still unverified follows in refuseStalePages).
 */
export async function openResynced<T extends { content: ContentRoot }>(config: CredentialedSite, pages: readonly string[], resync: PublishResync, open: () => Promise<T>): Promise<T> {
  const opened = await open();
  if (opened.content.notReread.length === 0) return opened;
  const registry = await loadRegistry();
  const listsById = (plugin: string): boolean => registry.get(plugin)?.descriptor.capabilities.scopedListing === true;
  const groups = resyncGroups(opened.content.notReread, pages, config.sources, listsById);
  if (groups.size === 0) return opened;
  await opened.content.dispose();
  await phase('publish.resync', () => resyncSources(config, groups, resync, registry));
  return open();
}
