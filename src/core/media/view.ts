// Items as core answers them. The facts of a version (width and height) come from the validation receipt beside its
// bytes; nothing else the file holds, such as its EXIF, is ever read out.
import type { CatalogItem, ItemVersion } from '../../catalog/index.js';
import type { ImageFacts } from '../../files/facts.js';
import { imageFactsOf } from '../../files/upload/receipts.js';
import type { Store } from '../../store/types.js';
import { currentOf } from './lookup.js';
import type { ItemRow, ItemView } from './schemas.js';

type ReadFacts = (version: ItemVersion) => Promise<ImageFacts | null>;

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

async function viewWith(item: CatalogItem, factsOf: ReadFacts): Promise<ItemView> {
  const { aliases, created, current } = item;
  const versions = [];
  for (const version of item.versions) {
    const facts = await factsOf(version);
    versions.push({ ...versionOf(version), width: facts?.width ?? null, height: facts?.height ?? null });
  }
  return { ...fieldsOf(item), aliases, created, current, versions };
}

export const viewOf = (store: Store, item: CatalogItem): Promise<ItemView> =>
  viewWith(item, (version) => imageFactsOf(store, version));

/**
 * The view of an item whose change is saved: a receipt that cannot be read leaves its width and height null and is no
 * failure, which would hide the change. After the first one the store is not asked again.
 */
export function savedViewOf(store: Store, item: CatalogItem): Promise<ItemView> {
  let isAnswering = true;
  return viewWith(item, async (version) => {
    if (!isAnswering) return null;
    try {
      return await imageFactsOf(store, version);
    } catch {
      isAnswering = false;
      return null;
    }
  });
}
