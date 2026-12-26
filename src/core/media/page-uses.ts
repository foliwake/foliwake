// What pages of a channel took from the catalog, read from their own bindings (docs/contracts/media-catalog.md §7.1):
// for work that has to prove what the pages of a release show, such as `foliwake asset import --verify --preview`.
// Nothing is resolved now: an answer says what the release was built from, whatever became of the items since.
import type { z } from 'zod';

import { readUses } from '../../bindings/store.js';
import type { CatalogItem } from '../../catalog/index.js';
import type { AssetUse, AssetVersion } from '../../content/page-assets.js';
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import { type SideEntry, readRefs, readSide } from '../pages/release-sides.js';
import type { Media } from './access.js';
import { readableItems } from './lookup.js';
import type { PageUses, pageUsesInput } from './schemas.js';

type Input = z.output<typeof pageUsesInput>;
type UsedItem = NonNullable<NonNullable<PageUses['pages'][number]['page']>['uses']>[number];

/** How many uses records are read at once. */
const RECORDS_AT_ONCE = 16;

const releaseChanged = () =>
  refusal('MEDIA_RELEASE_CHANGED', 'conflict', 'The channel shows another release since it was read; read it again.');

/** A use as its page bound it; an item the caller may not read is not named. */
function usedItem(readable: ReadonlySet<string>, versions: Record<string, AssetVersion>, use: AssetUse): UsedItem {
  const { occ, as, to } = use;
  const [item, n] = to.split('@') as [string, string];
  if (!readable.has(item)) return { occ, as: null, item: null, version: null, sha256: null };
  return { occ, as, item, version: Number(n), sha256: versions[to]?.sha256 ?? null };
}

async function usesOf(store: Store, readable: ReadonlySet<string>, { bound }: SideEntry): Promise<UsedItem[] | null> {
  const assets = bound?.assets;
  if (assets === undefined) return [];
  const record = await readUses(store, 'assets', assets.uses as Digest);
  if (record === null) return null;
  const { uses } = JSON.parse(Buffer.from(record).toString('utf8')) as { uses: AssetUse[] };
  return uses.map((use) => usedItem(readable, assets.versions as Record<string, AssetVersion>, use));
}

const idsOf = (items: readonly CatalogItem[]): Set<string> => new Set(items.map(({ id }) => id));

/** The pages at `paths` in the release the channel shows, each with the items it was built from. */
export async function readPageUses(media: Media, { channel, release, paths }: Input): Promise<PageUses> {
  const { store, catalog } = media;
  const shown = (await readRefs(store))[channel];
  if (release !== undefined && release !== shown) throw releaseChanged();
  if (shown === null) return { release: null, pages: paths.map((path) => ({ path, page: null })) };
  const side = await readSide(store, channel, shown);
  const byPath = new Map([...side.entries.values()].map((entry) => [entry.path, entry]));
  const readable = idsOf(readableItems(media, (await catalog.read()).state));
  const answerOf = async (path: string): Promise<PageUses['pages'][number]> => {
    const entry = byPath.get(path);
    if (entry === undefined) return { path, page: null };
    return { path, page: { sourceDigest: entry.sourceDigest, uses: await usesOf(store, readable, entry) } };
  };
  const pages: PageUses['pages'] = [];
  for (let at = 0; at < paths.length; at += RECORDS_AT_ONCE) {
    pages.push(...(await Promise.all(paths.slice(at, at + RECORDS_AT_ONCE).map(answerOf))));
  }
  return { release: shown, pages };
}
