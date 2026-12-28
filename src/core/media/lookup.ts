// Every way from a catalog state to an item, or to the fact that one exists: by name, by path, by its bytes, as the
// item of a request, and in a list. Each passes the access check (./access.ts), and no other file of core takes items
// out of a state (test/core/media-access.test.js). Whether something is in the way is decided from the whole state; who
// it is, is told only to a caller who may read it.
import { AssetIndex, type CatalogItem, type CatalogState } from '../../catalog/index.js';
import type { ItemVersion, VersionFacts } from '../../catalog/index.js';
import { refusal } from '../errors.js';
import { type Media, type MediaAction, mayUse } from './access.js';
import { voidRefusal } from './errors.js';

const allItems = (state: CatalogState): CatalogItem[] => Object.values(state.items);

const unknownItem = () => refusal('MEDIA_ITEM_UNKNOWN', 'not_found', 'The catalog of this site has no such item.');

const forbidden = () =>
  refusal('ROLE_FORBIDS', 'forbidden', 'The role of this grant does not allow a change of this item.');

/** The current version, which is the one added last: a long history is not searched for it. */
export function currentOf({ versions, current }: CatalogItem): ItemVersion {
  const last = versions.at(-1)!;
  return last.n === current ? last : versions.find(({ n }) => n === current)!;
}

/** Whether the current version of the item has these bytes, in this format. */
function hasBytes(item: CatalogItem, { sha256, ext }: VersionFacts): boolean {
  const current = currentOf(item);
  return current.sha256 === sha256 && current.ext === ext;
}

/** Whether the item shows this very file now: its bytes and format, and what its author called it. */
export const showsFile = (item: CatalogItem, version: VersionFacts): boolean =>
  hasBytes(item, version) && currentOf(item).original === version.original;

/** The item a path names now: its own path, or a former one; null for none. */
function itemAt(state: CatalogState, path: string): CatalogItem | null {
  return allItems(state).find((item) => item.path === path || item.aliases.includes(path)) ?? null;
}

/**
 * What each of `names` means to the caller: an item they may read, else the names nearest to it among those items. A
 * name they may not see is as unknown as one that does not exist.
 */
export function lookUpNames(media: Media, state: CatalogState, names: readonly string[]) {
  const readable = readableItems(media, state).map((item) => [item.id, item]);
  const index = new AssetIndex({ items: Object.fromEntries(readable) as CatalogState['items'] });
  return names.map((name) => {
    const isId = name.startsWith('~');
    const item = index.find(isId ? { by: 'id', id: name.slice(1) } : { by: 'path', path: name });
    return { name, item, near: item !== null || isId ? [] : index.near(name) };
  });
}

/** The version `n` of an item. */
export function requireVersion(item: CatalogItem, n: number): ItemVersion {
  const version = item.versions.find((each) => each.n === n);
  if (version === undefined) throw refusal('MEDIA_VERSION_UNKNOWN', 'not_found', 'The item has no such version.');
  return version;
}

/** The items the caller may read, those in the trash too: only for a look-up by name. */
const readableItems = (media: Media, state: CatalogState): CatalogItem[] =>
  allItems(state).filter((item) => mayUse(media, item, 'read'));

/** The items the caller may read that are in the catalog, or in its trash: what lists, folders and tags are made of. */
export const listedItems = (media: Media, state: CatalogState, where: CatalogItem['state'] = 'active'): CatalogItem[] =>
  readableItems(media, state).filter((item) => item.state === where);

/** The items with these IDs that the caller may read, as they are now. */
export function readableByIds(
  who: Pick<Media, 'grant' | 'site'>,
  state: CatalogState,
  ids: readonly string[],
): CatalogItem[] {
  const items = ids.map((id) => state.items[id]).filter((item) => item !== undefined);
  return items.filter((item) => mayUse(who, item, 'read'));
}

/** The item a client's name means (a path, a former path, `~<id>`), for a caller who may do `action` to it. */
export function requireItem(media: Media, state: CatalogState, name: string, action: MediaAction): CatalogItem {
  const item = name.startsWith('~') ? (state.items[name.slice(1)] ?? null) : itemAt(state, name);
  if (item === null || !mayUse(media, item, 'read')) throw unknownItem();
  if (!mayUse(media, item, action)) throw forbidden();
  return item;
}

/** The same item for a change that one in the trash does not take: it is restored first. */
export function requireActive(media: Media, state: CatalogState, name: string): CatalogItem {
  const item = requireItem(media, state, name, 'write');
  if (item.state === 'trashed') throw voidRefusal('item-trashed');
  return item;
}

/**
 * Refuses to show an item the caller may not read. Every answer that holds an item asks it for that very item (view.ts),
 * wherever the item came from: a state, a commit that just applied, or the journal's history.
 */
export function requireShown(media: Media, item: CatalogItem): void {
  if (!mayUse(media, item, 'read')) throw unknownItem();
}

/** The item with this id, which a request of the caller made or changed; null when the state has none (yet). */
export function itemOfRequest(media: Media, state: CatalogState, id: string): CatalogItem | null {
  const item = state.items[id] ?? null;
  if (item !== null && !mayUse(media, item, 'read')) throw unknownItem();
  return item;
}

/**
 * The item in the way at `path`, where the caller wants to put one; null when the path is free. Refused when the caller
 * may not put an item there, and, naming nobody, when the item in the way is one the caller may not read.
 */
export function occupantOf(media: Media, state: CatalogState, path: string): CatalogItem | null {
  if (!mayUse(media, { path }, 'read') || !mayUse(media, { path }, 'write')) throw forbidden();
  const item = itemAt(state, path);
  if (item !== null && !mayUse(media, item, 'read')) throw voidRefusal('name-taken');
  return item;
}

/** The refusal of a path that an item in the trash keeps; `item`: one the caller may read (occupantOf). */
export function reservedRefusal({ path }: CatalogItem) {
  const text = `The name belongs to "${path}", which is in the trash. Restore it, or choose another name.`;
  return refusal('MEDIA_NAME_TRASHED', 'conflict', text);
}

/**
 * Whether an active item has the bytes of the file now, whatever its author called it; null when none does. `item` is
 * the first one the caller may read, in path order, and null when they may read none.
 */
export function duplicateOf(
  media: Media,
  state: CatalogState,
  version: VersionFacts,
): { item: CatalogItem | null } | null {
  const same = allItems(state).filter((item) => item.state === 'active' && hasBytes(item, version));
  if (same.length === 0) return null;
  const readable = same.filter((item) => mayUse(media, item, 'read'));
  const [first = null] = readable.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { item: first };
}

/** The refusal of a file that another item shows; `item`: the one the caller may be told of. */
export function duplicateRefusal(item: CatalogItem | null) {
  const where = item === null ? '' : `, as "${item.path}"`;
  return refusal('MEDIA_DUPLICATE', 'conflict', `This file is in the catalog already${where}.`);
}
