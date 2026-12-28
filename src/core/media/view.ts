// Items as core answers them: the only way an item leaves core, so the access check is asked here for the very item that
// is shown, be it one of the state, one a commit just left or one replayed from the journal's history. The facts of a version (width and height) come from the validation receipt beside its
// bytes; nothing else the file holds, such as its EXIF, is ever read out.
import { type CatalogItem, type ItemVersion, historyOf, isPictureVersion } from '../../catalog/index.js';
import type { ImageFacts } from '../../files/facts.js';
import { imageFactsOf } from '../../files/upload/receipts.js';
import type { Media } from './access.js';
import { answerForbidden } from './errors.js';
import { currentOf, requireShown } from './lookup.js';
import type { ItemRow, ItemView } from './schemas.js';

type ReadFacts = (version: ItemVersion) => Promise<ImageFacts | null>;

const versionOf = ({ n, sha256, ext, bytes, original, at, by }: ItemVersion) => ({
  ...{ n, sha256, ext, bytes, at, by },
  original: original ?? null,
});

/** The width and height of a picture, by the receipt of its check; no store is asked about a file of another kind. */
export const pictureFactsOf = async ({ store }: Media, version: ItemVersion): Promise<ImageFacts | null> =>
  isPictureVersion(version) ? imageFactsOf(store, version) : null;

const fieldsOf = ({ id, path, kind, title, fields, tags, rev, state, trashed }: CatalogItem) => ({
  id,
  path,
  kind,
  title,
  alt: fields.alt ?? null,
  tags,
  rev,
  state,
  trashed: trashed ?? null,
});

export function rowOf(media: Media, item: CatalogItem): ItemRow {
  requireShown(media, item);
  return { ...fieldsOf(item), current: versionOf(currentOf(item)) };
}

/** The files of its versions, to compare a local file with: nothing is read for it. */
export function versionsOf(media: Media, item: CatalogItem) {
  requireShown(media, item);
  return historyOf(item);
}

async function viewWith(media: Media, item: CatalogItem, factsOf: ReadFacts): Promise<ItemView> {
  requireShown(media, item);
  const { aliases, created, current } = item;
  const versions = [];
  for (const version of item.versions) {
    const facts = await factsOf(version);
    versions.push({ ...versionOf(version), width: facts?.width ?? null, height: facts?.height ?? null });
  }
  return { ...fieldsOf(item), aliases, created, current, versions };
}

export const viewOf = (media: Media, item: CatalogItem): Promise<ItemView> =>
  viewWith(media, item, (version) => pictureFactsOf(media, version));

/**
 * The view of an item whose change is saved: a receipt that cannot be read leaves its width and height null and is no
 * failure, which would hide the change. After the first one the store is not asked again. A caller who may not see the
 * item as the change left it is told that the change is saved, and nothing of the item.
 */
export async function savedViewOf(media: Media, item: CatalogItem): Promise<ItemView> {
  try {
    requireShown(media, item);
  } catch (error) {
    throw answerForbidden(error);
  }
  let isAnswering = true;
  return viewWith(media, item, async (version) => {
    if (!isAnswering) return null;
    try {
      return await pictureFactsOf(media, version);
    } catch {
      isAnswering = false;
      return null;
    }
  });
}
