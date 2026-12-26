// Where a picture stands (docs/contracts/media-catalog.md §11, `media.uses`): the pages that show an item on the live
// site and in the preview, and which version each shows. Told from the entries of the two content releases, which list
// the versions they bind (§7.1): no page body, no uses record and no list of the storage is read.
import type { CatalogItem } from '../../catalog/index.js';
import { joinPageUrl } from '../../sites/urls.js';
import { requireSiteAccess } from '../grants.js';
import { type ChannelSides, sidesOf } from '../pages/channel-sides.js';
import { type Side, type SideEntry, readRefs } from '../pages/release-sides.js';
import { type SharedPart, sharedParts } from '../pages/shared-parts.js';
import { type LinkBases, linkBases } from '../pages/view.js';
import { scrubberFor } from '../scrub.js';
import type { CoreContext } from '../trpc.js';
import { openMedia } from './access.js';
import { requireItem } from './lookup.js';
import { type ChannelUses, type ItemUses, USES_MAX, type UsedOnPage, type UsingPage } from './schemas.js';

/** The versions of `item` a page is bound to, the earliest first. */
function versionsIn({ bound }: SideEntry, item: CatalogItem): number[] {
  const keys = Object.keys(bound?.assets?.versions ?? {});
  const own = keys.map((key) => key.split('@')).filter(([id]) => id === item.id);
  return own.map(([, n]) => Number(n)).sort((a, b) => a - b);
}

/** The pages of a channel that show the item, with the versions they show, by page ID. */
function shownOn(side: Side | null, item: CatalogItem): Map<string, number[]> {
  const pages = [...(side?.entries ?? [])].map(([id, entry]) => [id, versionsIn(entry, item)] as const);
  return new Map(pages.filter(([, versions]) => versions.length > 0));
}

interface Channel {
  entries: ReadonlyMap<string, SideEntry>;
  shown: ReadonlyMap<string, number[]>;
  /** The base of its addresses; null when it has none. */
  base: string | null;
}

const channelOf = (side: Side | null, item: CatalogItem, base: string | null): Channel => ({
  entries: side?.entries ?? new Map(),
  shown: shownOn(side, item),
  base,
});

function countsOf({ shown }: Channel): ChannelUses {
  const counts = new Map<number, number>();
  for (const n of [...shown.values()].flat()) counts.set(n, (counts.get(n) ?? 0) + 1);
  const versions = [...counts].map(([n, pages]) => ({ n, pages })).sort((a, b) => b.n - a.n);
  return { pages: shown.size, versions };
}

/** A shared part has no address of its own: it is looked at on a page of this channel that shows it. */
function addressIn({ entries, base }: Channel, path: string, part: SharedPart | undefined): string | null {
  if (part === undefined) return joinPageUrl(base, path);
  const hasHost = [...entries.values()].some((entry) => entry.path === part.host);
  return hasHost ? joinPageUrl(base, part.host) : null;
}

function useIn(channel: Channel, page: string, parts: ReadonlyMap<string, SharedPart>): UsedOnPage | null {
  const versions = channel.shown.get(page);
  const entry = channel.entries.get(page);
  if (versions === undefined || entry === undefined) return null;
  return { path: entry.path, versions, link: addressIn(channel, entry.path, parts.get(entry.path)) };
}

const byPath = (a: UsingPage, b: UsingPage): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** What the answer is made of beside the item. */
export interface UsesFrom extends ChannelSides {
  bases: LinkBases;
  /** Takes the site's private values out of a title. */
  scrub: (text: string) => string;
}

/** The pages of the two channels that show the item. */
export function usesIn(item: CatalogItem, { preview, live, chrome, bases, scrub }: UsesFrom): ItemUses {
  const inPreview = channelOf(preview, item, bases.preview);
  const onLive = channelOf(live, item, bases.live);
  const parts = sharedParts(chrome, preview, live);
  const pageOf = (id: string): UsingPage => {
    const entry = (inPreview.entries.get(id) ?? onLive.entries.get(id))!;
    const title = entry.title === null ? null : scrub(entry.title);
    const shared = parts.get(entry.path)?.slot ?? null;
    return {
      id,
      title,
      path: entry.path,
      shared,
      live: useIn(onLive, id, parts),
      preview: useIn(inPreview, id, parts),
    };
  };
  const ids = new Set([...inPreview.shown.keys(), ...onLive.shown.keys()]);
  const pages = [...ids].map(pageOf).sort(byPath);
  return {
    item: item.id,
    current: item.current,
    live: live && countsOf(onLive),
    preview: preview && countsOf(inPreview),
    total: pages.length,
    pages: pages.slice(0, USES_MAX),
  };
}

/**
 * The pages that show the item of a name. It names pages that are not live, so it asks for the right to read the site's
 * pages too, as `pages.list` does.
 */
export async function usesOf(ctx: CoreContext, input: { site: string; item: string }): Promise<ItemUses> {
  const media = await openMedia(ctx, input.site, 'read');
  const site = await requireSiteAccess(ctx, input.site, 'read');
  // The releases first: a version they show is then never newer than the catalog that is read after them.
  const refs = await readRefs(media.store);
  const sides = await sidesOf(ctx.runtime, site.id, media.store, refs);
  const { state } = await media.catalog.read();
  const item = requireItem(media, state, input.item, 'read');
  return usesIn(item, { ...sides, bases: linkBases(media.config), scrub: scrubberFor(site.privateValues) });
}
