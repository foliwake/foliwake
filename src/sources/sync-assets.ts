// The items of the media catalog that the pages of a sync name (docs/contracts/media-catalog.md §6.1): each reference is
// resolved to an item now, checked, and kept in the snapshot, so that nothing that happens to a path later changes what
// a selected snapshot means.
import type { CheckedAssets, CheckedAssetsOptions, NameMap } from '../catalog/index.js';
import { checkAgain, checkedAssets, keptName } from '../catalog/index.js';
import { hasErrors } from '../content/diagnostics.js';
import type { AssetProblem, AssetUseKind, NamedAsset, PageAssets } from '../content/page-assets.js';
import type { PageResult } from '../content/page.js';
import type { SnapshotAsset } from './snapshot-manifest.js';
import { type Selection, type SourceSite, readManifest } from './snapshots.js';

/** What a sync is told about the site's catalog; absent: a page that names an item fails the sync. */
export type SyncAssets = Omit<CheckedAssetsOptions, 'before'>;

/** The names of one sync: how its pages resolve them, and what a name is kept as that no page shows. */
export interface SyncNames {
  /** Null without a catalog. */
  assets: PageAssets | null;
  meaning: CheckedAssets['meaning'];
}

/** `previous`: the selection the sync replaces, whose items its names must still mean. */
export function namesOfSync(
  site: SourceSite,
  source: string,
  options: SyncAssets | undefined,
  previous: Selection | null,
): SyncNames {
  const before = async (): Promise<NameMap> =>
    previous === null ? {} : ((await readManifest(site, source, previous.snapshot)).assets ?? {});
  if (options === undefined) {
    return { assets: null, meaning: async (reference) => keptName(reference, await before(), null) };
  }
  const assets = checkedAssets({ ...options, before });
  return { assets, meaning: assets.meaning };
}

type NamePlace = Omit<NamedAsset, 'occ'>;

/** A problem of a name that the page itself does not tell. */
export interface NameProblemOnPage {
  page: PageResult;
  at: NamePlace;
  problem: AssetProblem;
}

export interface NamedItems {
  /** The map `assets` of the snapshot, sorted; null when its pages name no item. */
  assets: Record<string, SnapshotAsset> | null;
  /** Names in blocks that no page rendered: of no valid form, or meaning another item than before. */
  problems: NameProblemOnPage[];
}

/**
 * The items the pages of a snapshot name: those they show, and those named in a block the live code does not know, for
 * code that will read it. A name of these that means nothing yet is left out, and the preview with that code says so.
 */
export async function namedItems(pages: readonly PageResult[], { meaning }: SyncNames): Promise<NamedItems> {
  const items = new Map(pages.flatMap((page) => Object.entries(page.assets?.items ?? {})));
  const problems: NameProblemOnPage[] = [];
  for (const page of pages.filter(({ diagnostics }) => !hasErrors(diagnostics))) {
    for (const at of page.assetNames ?? []) {
      if (items.has(at.reference)) continue;
      const found = await meaning(at.reference);
      if (found?.kind === 'item') items.set(at.reference, found.item);
      if (found?.kind === 'problem') problems.push({ page, at, problem: found });
    }
  }
  return { assets: mapOf(items), problems };
}

/** An item a page shows or links: how, and where the page names it first. A name of an error-free page has one use. */
interface ShownItem {
  at: NamePlace;
  use: AssetUseKind;
  item: string;
}

function shownItems(page: PageResult): ShownItem[] {
  const start = { line: 1, column: 1 };
  return Object.entries(page.assets?.items ?? {}).map(([reference, item]) => {
    const at = page.assetNames?.find((name) => name.reference === reference) ?? { ...start, reference };
    const use = page.assets!.uses.find(({ as }) => as === reference)!.use;
    return { at, use, item };
  });
}

/**
 * The items that pages show and may show no more: asked right before a snapshot is selected, for a sync renders its
 * pages without the site's lease. The catalog is read once, and not at all when the pages show no item.
 */
export async function noLongerShown(
  pages: readonly PageResult[],
  options: SyncAssets | undefined,
): Promise<NameProblemOnPage[]> {
  const shown = pages.flatMap((page) => shownItems(page).map((each) => ({ page, ...each })));
  if (options === undefined || shown.length === 0) return [];
  const problemOf = await checkAgain(options);
  return shown.flatMap(({ page, at, use, item }) => {
    const problem = problemOf({ reference: at.reference, use }, item);
    return problem === null ? [] : [{ page, at, problem }];
  });
}

function mapOf(items: ReadonlyMap<string, string>): NamedItems['assets'] {
  if (items.size === 0) return null;
  const names = [...items].sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(names.map(([ref, item]) => [ref, { item, ref }]));
}
