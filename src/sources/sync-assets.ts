// The items of the media catalog that the pages of a sync name (docs/contracts/media-catalog.md §6.1): each reference is
// resolved to an item now, checked, and kept in the snapshot, so that nothing that happens to a path later changes what
// a selected snapshot means.
import type { CheckedAssetsOptions, NameMap } from '../catalog/page-assets.js';
import { checkedAssets } from '../catalog/page-assets.js';
import { type PageAssets, isAssetReference } from '../content/page-assets.js';
import type { PageResult } from '../content/page.js';
import { documentImageReferences } from '../content/page.js';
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

/** The references of a document that may stand in a block the live code does not know, so that no page used them. */
function writtenIn(bytes: Uint8Array, authoringDefault: string | null): string[] {
  const text = Buffer.from(bytes).toString('utf8');
  if (!text.includes('asset:')) return [];
  return documentImageReferences(text, authoringDefault)
    .filter(isAssetReference)
    .map((reference) => reference.trim());
}

export interface NamedAssetsInput {
  pages: readonly Pick<PageResult, 'assets'>[];
  documents: Iterable<{ bytes: Uint8Array }>;
  assets: PageAssets | null;
  authoringDefault: string | null;
}

/**
 * The map `assets` of a snapshot, sorted; null when its pages name no item. Beside what the pages use it holds every
 * item an image of a document names, for code that will read a block the live code does not: that code's preview finds
 * them here. One that means nothing is left out, and that preview says so.
 */
export async function namedAssets(input: NamedAssetsInput): Promise<Record<string, SnapshotAsset> | null> {
  const { pages, documents, assets, authoringDefault } = input;
  const items = new Map<string, string>(pages.flatMap((page) => Object.entries(page.assets?.items ?? {})));
  for (const { bytes } of assets === null ? [] : documents) {
    for (const reference of writtenIn(bytes, authoringDefault)) {
      if (items.has(reference)) continue;
      const found = await assets!.resolve({ reference, occ: '', source: '', pageId: null });
      if (found.kind === 'bound') items.set(reference, found.item);
    }
  }
  if (items.size === 0) return null;
  const names = [...items].sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(names.map(([ref, item]) => [ref, { item, ref }]));
}
