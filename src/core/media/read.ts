// Reading the catalog: a filtered page of items, one item with its versions, and what became of a request. A list is
// read from the whole state in memory; pages follow its order, so an item that gets another place between two pages can
// be missed or seen twice.
import type { z } from 'zod';

import { type CatalogItem, PICTURE_KIND, imageLimitOf } from '../../catalog/index.js';
import type { Media } from './access.js';
import { type Place, decodeCursor, encodeCursor } from './cursor.js';
import { currentOf, listedItems, lookUpNames, requireItem } from './lookup.js';
import type { ItemList, ItemView, RequestView, ResolvedNames, listInput, resolveInput } from './schemas.js';
import { pictureFactsOf, rowOf, versionsOf, viewOf } from './view.js';

type ListInput = z.output<typeof listInput>;
type ResolveInput = z.output<typeof resolveInput>;

const DEFAULT_LIMIT = 50;

/** Every text of an item a query looks in. */
function textsOf({ path, title, tags, fields }: CatalogItem): string[] {
  const { alt = '' } = fields;
  return [path, title, ...tags, ...(typeof alt === 'string' ? [alt] : Object.values(alt))];
}

/**
 * Whether it is a picture and nobody said what it shows, in any language. An empty text was saved on purpose: the
 * picture is decoration. A text in one language is one; which languages a site needs, the catalog does not know.
 */
function lacksAlt({ kind, fields: { alt } }: CatalogItem): boolean {
  if (kind !== PICTURE_KIND) return false;
  return alt === undefined || (typeof alt !== 'string' && Object.keys(alt).length === 0);
}

/** Whether an item is one of the list that these filters make. */
export function fits(item: CatalogItem, { folder, kind, tags, query, withoutAlt }: Omit<ListInput, 'site'>): boolean {
  if (folder !== undefined && !item.path.startsWith(`${folder}/`)) return false;
  if (kind !== undefined && item.kind !== kind) return false;
  if (tags !== undefined && !tags.every((tag) => item.tags.includes(tag))) return false;
  if (withoutAlt === true && !lacksAlt(item)) return false;
  if (query === undefined) return true;
  const wanted = query.toLowerCase();
  return textsOf(item).some((text) => text.toLowerCase().includes(wanted));
}

/**
 * The place of an item in the list asked for. Its last change is its current version, and of one in the trash that it
 * was put there: see the contract, §11.
 */
const placeOf = (item: CatalogItem, { order }: ListInput): Place => ({
  at: order === 'newest' ? (item.trashed ?? currentOf(item)).at : null,
  path: item.path,
});

/** The latest time first, then the path. No two items have one place, since no two have one path. */
function comparePlaces(a: Place, b: Place): number {
  if (a.at !== b.at) return (a.at ?? '') > (b.at ?? '') ? -1 : 1;
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

export async function listItems(media: Media, input: ListInput): Promise<ItemList> {
  const after = decodeCursor(input);
  const { state } = await media.catalog.read();
  const listed = listedItems(media, state, input.trashed ? 'trashed' : 'active');
  const fitting = listed.filter((item) => fits(item, input));
  const placed = fitting.map((item) => ({ item, place: placeOf(item, input) }));
  const rest = after === null ? placed : placed.filter(({ place }) => comparePlaces(place, after) > 0);
  rest.sort((a, b) => comparePlaces(a.place, b.place));
  const page = rest.slice(0, input.limit ?? DEFAULT_LIMIT);
  const cursor = page.length < rest.length ? encodeCursor(input, page.at(-1)!.place) : null;
  return { items: page.map(({ item }) => rowOf(media, item)), total: fitting.length, cursor };
}

export async function getItem(media: Media, name: string): Promise<ItemView> {
  const { state } = await media.catalog.read();
  return viewOf(media, requireItem(media, state, name, 'read'));
}

/**
 * What the names in a page's references mean now: each item with its current version, or the nearest names. `versions`:
 * with the files of its versions, which the state has at hand. A name given twice is one name.
 */
export async function resolveNames(media: Media, { names, versions = false }: ResolveInput): Promise<ResolvedNames> {
  const { state } = await media.catalog.read();
  const answers: ResolvedNames['names'] = [];
  const found = lookUpNames(media, state, [...new Set(names)]);
  for (let at = 0; at < found.length; at += SIZES_AT_ONCE) {
    const some = found.slice(at, at + SIZES_AT_ONCE);
    answers.push(...(await Promise.all(some.map((each) => resolvedName(media, each, versions)))));
  }
  return { maxBytes: imageLimitOf(media.config), names: answers };
}

/** How many receipts are read at once for the sizes of pictures. */
const SIZES_AT_ONCE = 16;

type LookedUp = ReturnType<typeof lookUpNames>[number];

async function resolvedName(media: Media, { name, item, near }: LookedUp, withVersions: boolean) {
  if (item === null) return { name, item, near };
  const facts = await pictureFactsOf(media, currentOf(item));
  const size = facts && { width: facts.width, height: facts.height };
  const history = withVersions ? versionsOf(media, item) : {};
  return { name, item: { ...rowOf(media, item), size, ...history }, near };
}

/** What became of a request, by its id alone. */
export async function requestState(media: Media, request: string): Promise<RequestView> {
  const found = await media.catalog.status(request, null);
  if (found.status === 'void') return { request, state: 'void', reason: found.reason };
  const isKnown = found.status === 'applied' || found.status === 'pending';
  return { request, state: isKnown ? (found.status as 'applied' | 'pending') : 'unknown', reason: null };
}
