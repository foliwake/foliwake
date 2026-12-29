// Where a picture stands (docs/contracts/media-catalog.md §11, `media.uses`): the pages that show an item on the live
// site and in the preview, and which version each shows. Told from the entries of the two content releases, which list
// the versions they bind (§7.1): no page body, no uses record and no list of the storage is read.
import type { CatalogItem } from '../../catalog/index.js';
import { joinPageUrl } from '../../sites/urls.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import { requireSiteAccess } from '../grants.js';
import { type Chrome, type SiteReads, chromeOf, sidesOf } from '../pages/channel-sides.js';
import { type Refs, type Side, type SideEntry, readRefs } from '../pages/release-sides.js';
import { type SharedPart, sharedParts } from '../pages/shared-parts.js';
import { linkBases } from '../pages/view.js';
import { scrubberFor } from '../scrub.js';
import type { CoreContext } from '../trpc.js';
import { type Media, openMedia } from './access.js';
import { requireItem } from './lookup.js';
import { type SourceOf, pagesInSources } from './page-sources.js';
import { type ChannelUses, type ItemUses, USES_MAX, type UsedOnPage, type UsingPage } from './uses-schemas.js';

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

/** One channel as it is: its pages, and the header and footer that its own code gives them. */
export interface ChannelNow {
  side: Side | null;
  chrome: Chrome;
  /** The base of its addresses; null when it has none. */
  base: string | null;
}

interface Channel extends Pick<ChannelNow, 'base'> {
  entries: ReadonlyMap<string, SideEntry>;
  shown: ReadonlyMap<string, number[]>;
  parts: ReadonlyMap<string, SharedPart>;
}

const channelOf = ({ side, chrome, base }: ChannelNow, item: CatalogItem): Channel => ({
  entries: side?.entries ?? new Map(),
  shown: shownOn(side, item),
  // Its own pages alone show a part, so a page of the other channel is never named for it.
  parts: sharedParts(chrome, side, null),
  base,
});

function countsOf({ shown }: Channel): ChannelUses {
  const counts = new Map<number, number>();
  for (const n of [...shown.values()].flat()) counts.set(n, (counts.get(n) ?? 0) + 1);
  const versions = [...counts].map(([n, pages]) => ({ n, pages })).sort((a, b) => b.n - a.n);
  return { pages: shown.size, versions };
}

function useIn({ entries, shown, parts, base }: Channel, page: string): UsedOnPage | null {
  const versions = shown.get(page);
  const entry = entries.get(page);
  if (versions === undefined || entry === undefined) return null;
  const { path } = entry;
  const part = parts.get(path);
  // A shared part has no address of its own: it is looked at on a page that shows it, and without one not at all.
  const at = part === undefined ? path : part.host;
  return { path, shared: part?.slot ?? null, versions, link: at === null ? null : joinPageUrl(base, at) };
}

const byPath = (a: UsingPage, b: UsingPage): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** What the answer is made of beside the item. */
export interface UsesFrom {
  preview: ChannelNow;
  live: ChannelNow;
  sourceOf: SourceOf;
  /** Takes the site's private values out of a title. */
  scrub: (text: string) => string;
}

function sourcesOf(pages: Iterable<string>, sourceOf: SourceOf): ItemUses['sources'] {
  const counts = { has: 0, gone: 0, unknown: 0 };
  for (const page of pages) counts[sourceOf(page)] += 1;
  return counts;
}

/** The pages of the two channels that show the item. */
export function usesIn(item: CatalogItem, { preview, live, sourceOf, scrub }: UsesFrom): ItemUses {
  const inPreview = channelOf(preview, item);
  const onLive = channelOf(live, item);
  const pageOf = (id: string): UsingPage => {
    const channel = inPreview.entries.has(id) ? inPreview : onLive;
    const { title, path } = channel.entries.get(id)!;
    return {
      id,
      title: title === null ? null : scrub(title),
      path,
      shared: channel.parts.get(path)?.slot ?? null,
      source: sourceOf(id),
      live: useIn(onLive, id),
      preview: useIn(inPreview, id),
    };
  };
  const ids = new Set([...inPreview.shown.keys(), ...onLive.shown.keys()]);
  const pages = [...ids].map(pageOf).sort(byPath);
  return {
    item: item.id,
    current: item.current,
    rev: item.rev,
    live: live.side && countsOf(onLive),
    preview: preview.side && countsOf(inPreview),
    sources: sourcesOf(inPreview.shown.keys(), sourceOf),
    total: pages.length,
    pages: pages.slice(0, USES_MAX),
  };
}

/** How often the two releases are read before a site that goes on changing is told to be one. */
const TRIES = 2;

const changing = () =>
  refusal(
    'MEDIA_SITE_CHANGING',
    'busy',
    'The site is being previewed or published right now; check again in a moment.',
  );

/**
 * What `read` gives of the releases that both refs name: the refs are read again at the end, and what was read between
 * two different ones is not used.
 */
export async function whileUnchanged<T>(store: Store, read: (refs: Refs) => Promise<T>): Promise<T> {
  let refs = await readRefs(store);
  for (let turn = 0; turn < TRIES; turn += 1) {
    const answer = await read(refs);
    const now = await readRefs(store);
    if (now.preview === refs.preview && now.live === refs.live) return answer;
    refs = now;
  }
  throw changing();
}

/** Both releases as they were at one moment, and what `readMore` reads after them. */
export async function atOneMoment<T>(reads: SiteReads, readMore: () => Promise<T>) {
  return whileUnchanged(reads.store, async (refs) => {
    const { preview, live } = await sidesOf(reads, refs);
    const [ofPreview, ofLive] = await Promise.all([chromeOf(reads, preview), chromeOf(reads, live)]);
    const more = await readMore();
    return { preview: { side: preview, chrome: ofPreview }, live: { side: live, chrome: ofLive }, more };
  });
}

/** The pages that show the item of a name. */
export async function usesOf(ctx: CoreContext, input: { site: string; item: string }): Promise<ItemUses> {
  return usesFor(ctx, await openMedia(ctx, input.site, 'read'), input.item);
}

/**
 * The same through a catalog that is open already. It names pages that are not live, so it asks for the right to read
 * the site's pages too, as `pages.list` does.
 */
export async function usesFor(ctx: CoreContext, media: Media, name: string): Promise<ItemUses> {
  const site = await requireSiteAccess(ctx, media.site.id, 'read');
  const reads = { runtime: ctx.runtime, site: site.id, store: media.store };
  // The catalog after the releases: a version they show is then never newer than it.
  const { preview, live, more } = await atOneMoment(reads, () => media.catalog.read());
  const item = requireItem(media, more.state, name, 'read');
  const bases = linkBases(media.config);
  return usesIn(item, {
    preview: { ...preview, base: bases.preview },
    live: { ...live, base: bases.live },
    sourceOf: await pagesInSources(media.config),
    scrub: scrubberFor(site.privateValues),
  });
}
