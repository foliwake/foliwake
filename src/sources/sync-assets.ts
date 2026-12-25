// The items of the media catalog that the pages of a sync name (docs/contracts/media-catalog.md §6.1): each reference is
// resolved to an item now, checked, and kept in the snapshot, so that nothing that happens to a path later changes what
// a selected snapshot means.
import { type CheckedAssetsOptions, type NameMap, checkedAssets } from '../catalog/index.js';
import { hasErrors } from '../content/diagnostics.js';
import type { AssetProblem, NamedAsset, PageAssets } from '../content/page-assets.js';
import type { PageResult } from '../content/page.js';
import type { SnapshotAsset } from './snapshot-manifest.js';
import { type Selection, type SourceSite, readManifest } from './snapshots.js';

/** What a sync is told about the site's catalog; absent: a page that names an item fails the sync. */
export type SyncAssets = Omit<CheckedAssetsOptions, 'before'>;

/** The resolution of one sync; `previous`: the selection it replaces, whose items its names must still mean. */
export function assetsOfSync(
  site: SourceSite,
  source: string,
  options: SyncAssets | undefined,
  previous: Selection | null,
): PageAssets | null {
  if (options === undefined) return null;
  const before = async (): Promise<NameMap> =>
    previous === null ? {} : ((await readManifest(site, source, previous.snapshot)).assets ?? {});
  return checkedAssets({ ...options, before });
}

/** An item a page names that means another one than in the selected snapshot, in a block that no page rendered. */
export interface UnrenderedProblem {
  page: PageResult;
  at: NamedAsset;
  problem: AssetProblem;
}

export interface NamedItems {
  /** The map `assets` of the snapshot, sorted; null when its pages name no item. */
  assets: Record<string, SnapshotAsset> | null;
  problems: UnrenderedProblem[];
}

/**
 * The items the pages of a snapshot name: those they show, and those named in a block the live code does not know, for
 * code that will read it. One of these that would mean another item than before is a problem like any other; one that
 * means nothing now is left out, and the preview with that code says so.
 */
export async function namedItems(pages: readonly PageResult[], assets: PageAssets | null): Promise<NamedItems> {
  const items = new Map(pages.flatMap((page) => Object.entries(page.assets?.items ?? {})));
  const problems: UnrenderedProblem[] = [];
  for (const page of pages.filter(({ diagnostics }) => !hasErrors(diagnostics))) {
    for (const at of page.assetNames ?? []) {
      const { reference } = at;
      if (assets === null || items.has(reference)) continue;
      const found = await assets.resolve({ reference, occ: '', source: page.source, pageId: page.id });
      if (found.kind === 'bound') items.set(reference, found.item);
      if (found.kind === 'problem' && found.code === 'CONTENT_ASSET_REBOUND')
        problems.push({ page, at, problem: found });
    }
  }
  return { assets: mapOf(items), problems };
}

function mapOf(items: ReadonlyMap<string, string>): NamedItems['assets'] {
  if (items.size === 0) return null;
  const names = [...items].sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(names.map(([ref, item]) => [ref, { item, ref }]));
}
