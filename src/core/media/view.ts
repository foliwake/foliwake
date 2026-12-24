// Items as core answers them, and how a name finds one. The facts of a version (width and height) come from the
// validation receipt beside its bytes; nothing else the file holds, such as its EXIF, is ever read out.
import type { CatalogItem, CatalogState, ItemVersion } from '../../catalog/index.js';
import { imageFactsOf } from '../../files/upload/receipts.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import { type Media, type MediaAction, mayUse } from './access.js';
import type { ItemRow, ItemView } from './schemas.js';

const currentOf = (item: CatalogItem): ItemVersion => item.versions.find(({ n }) => n === item.current)!;

const versionOf = ({ n, sha256, ext, bytes, at, by }: ItemVersion) => ({ n, sha256, ext, bytes, at, by });

const fieldsOf = ({ id, path, kind, title, fields, tags, rev }: CatalogItem) => ({
  id,
  path,
  kind,
  title,
  alt: fields.alt ?? null,
  tags,
  rev,
});

export const rowOf = (item: CatalogItem): ItemRow => ({ ...fieldsOf(item), current: versionOf(currentOf(item)) });

export async function viewOf(store: Store, item: CatalogItem): Promise<ItemView> {
  const { aliases, created, current } = item;
  const versions = [];
  for (const version of item.versions) {
    const facts = await imageFactsOf(store, version);
    versions.push({ ...versionOf(version), width: facts?.width ?? null, height: facts?.height ?? null });
  }
  return { ...fieldsOf(item), aliases, created, current, versions };
}

/** The item a path names now: its own path, or a former one; null for none. */
export function itemAt(state: CatalogState, path: string): CatalogItem | null {
  const items = Object.values(state.items);
  return items.find((item) => item.path === path || item.aliases.includes(path)) ?? null;
}

const unknownItem = () => refusal('MEDIA_ITEM_UNKNOWN', 'not_found', 'The catalog of this site has no such item.');

/** The item a client's name means (a path, a former path, `~<id>`), for a caller who may do `action` to it. */
export function requireItem(media: Media, state: CatalogState, name: string, action: MediaAction): CatalogItem {
  const item = name.startsWith('~') ? (state.items[name.slice(1)] ?? null) : itemAt(state, name);
  if (item === null || !mayUse(media, item, 'read')) throw unknownItem();
  if (!mayUse(media, item, action)) {
    throw refusal('ROLE_FORBIDS', 'forbidden', 'The role of this grant does not allow a change of this item.');
  }
  return item;
}
