// The items that no page shows (docs/contracts/media-catalog.md §11, `media.unused`): those of the catalog that no
// entry of the live release and none of the preview binds, in any version. Told from the entries alone, as `media.uses`
// tells where one item stands, so a missing uses record hides nothing. A release that cannot be read may show any item:
// then no item is told at all.
import type { z } from 'zod';

import type { CatalogItem } from '../../catalog/index.js';
import { requireSiteAccess } from '../grants.js';
import { type SiteReads, type SiteChannel, sideOf } from '../pages/channel-sides.js';
import type { Refs, Side } from '../pages/release-sides.js';
import type { CoreContext } from '../trpc.js';
import { type Media, openMedia } from './access.js';
import { currentOf, listedItems, requireShown } from './lookup.js';
import { fits } from './read.js';
import { type ReadChannel, UNUSED_MAX, UNUSED_TITLE_MAX, type UnusedItems, type unusedInput } from './uses-schemas.js';
import { whileUnchanged } from './uses.js';

type UnusedInput = z.output<typeof unusedInput>;
type Filters = Omit<UnusedInput, 'site'>;

/** One channel at the moment of the answer; `side`: its pages, null when there are none to look at. */
interface ChannelRead {
  told: ReadChannel;
  side: Side | null;
}

async function readChannel(reads: SiteReads, channel: SiteChannel, release: string | null): Promise<ChannelRead> {
  if (release === null) return { told: { state: 'none', release: null, pages: null }, side: null };
  try {
    const side = await sideOf(reads, channel, release);
    return { told: { state: 'read', release, pages: side!.entries.size }, side };
  } catch (error) {
    reads.runtime.logDetail(`media.unused: the release ${release} of ${channel} was not read: ${String(error)}`);
    return { told: { state: 'unread', release, pages: null }, side: null };
  }
}

/** The items that the pages of a side bind, whatever version of them. */
function boundOn(side: Side | null): string[] {
  const entries = [...(side?.entries.values() ?? [])];
  const versions = entries.flatMap(({ bound }) => Object.keys(bound?.assets?.versions ?? {}));
  return versions.map((version) => version.split('@')[0]!);
}

/** The time of the current version, the earliest first, then the path. */
function byAge(a: CatalogItem, b: CatalogItem): number {
  const [then, now] = [currentOf(a).at, currentOf(b).at];
  if (then !== now) return then < now ? -1 : 1;
  return a.path < b.path ? -1 : 1;
}

function rowOf(media: Media, item: CatalogItem): UnusedItems['items'][number] {
  requireShown(media, item);
  const { id, path, kind, title } = item;
  const { n, bytes, at, original } = currentOf(item);
  return {
    ...{ id, path, kind },
    title: title.length > UNUSED_TITLE_MAX ? null : title,
    original: original ?? null,
    current: { n, bytes, at },
  };
}

/** What both releases and the catalog say at one moment. */
async function readAll(reads: SiteReads, media: Media, refs: Refs) {
  const [live, preview] = await Promise.all([
    readChannel(reads, 'live', refs.live),
    readChannel(reads, 'preview', refs.preview),
  ]);
  // The catalog after the releases, as `media.uses` reads it.
  return { live, preview, catalog: await media.catalog.read() };
}

/** The items that fit the filters and stand on no page of the live site and the preview. */
export async function unusedItems(ctx: CoreContext, input: UnusedInput): Promise<UnusedItems> {
  return unusedIn(ctx, await openMedia(ctx, input.site, 'read'), input);
}

/** The same through a catalog that is open already. */
export async function unusedIn(ctx: CoreContext, media: Media, filters: Filters): Promise<UnusedItems> {
  // It tells of pages that are not live, as `media.uses` does.
  const site = await requireSiteAccess(ctx, media.site.id, 'read');
  const reads = { runtime: ctx.runtime, site: site.id, store: media.store };
  const { live, preview, catalog } = await whileUnchanged(media.store, (refs) => readAll(reads, media, refs));
  const from = { live: live.told, preview: preview.told, catalog: { revision: catalog.state.seq } };
  const isKnown = live.told.state !== 'unread' && preview.told.state !== 'unread';
  if (!isKnown) return { ...from, complete: false, total: null, bytes: null, items: [] };

  const bound = new Set([...boundOn(live.side), ...boundOn(preview.side)]);
  const fitting = listedItems(media, catalog.state).filter((item) => fits(item, filters));
  const unused = fitting.filter(({ id }) => !bound.has(id)).sort(byAge);
  return {
    ...from,
    complete: unused.length <= UNUSED_MAX,
    total: unused.length,
    bytes: unused.reduce((sum, item) => sum + currentOf(item).bytes, 0),
    items: unused.slice(0, UNUSED_MAX).map((item) => rowOf(media, item)),
  };
}
