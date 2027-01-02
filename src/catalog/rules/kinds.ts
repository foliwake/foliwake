// The kinds of catalog items (docs/contracts/media-catalog.md §4.1, §8): the extensions of each kind and the class its
// versions are stored in. Each schema of entries has a table of its own, written out here and never made from the
// engine's kinds registry: a journal keeps its meaning for ever, whatever formats the engine learns later.
import type { VersionFacts } from '../journal/types.js';

export interface CatalogKind {
  exts: readonly string[];
  class: VersionFacts['class'];
  /** Its versions say which extension the author's file had (`original`): the stored format tells nothing of it. */
  opaque?: true;
}

/** The kinds by id; a Map, so no inherited name such as `toString` is a kind. */
export type CatalogKinds = ReadonlyMap<string, CatalogKind>;

/** The kind of the items that pages show as pictures. */
export const PICTURE_KIND = 'image';

/** The kinds of `catalog-entry/1`. Never changed, not even by a new format: old entries are read by this table. */
export const KINDS_1: CatalogKinds = new Map([
  ['geojson', { exts: ['geojson'], class: 'media' }],
  ['audio', { exts: ['mp3'], class: 'media' }],
  ['text', { exts: ['csv', 'json', 'txt'], class: 'media' }],
  ['indexed', { exts: ['fwix'], class: 'media' }],
  // What is delivered of an image is made from its original, which is never delivered itself.
  ['image', { exts: ['jpg', 'png', 'webp', 'gif', 'avif'], class: 'private' }],
]);

/** The kinds of `catalog-entry/2`: those of `/1`, and a file of any format, only downloaded. Never changed either. */
export const KINDS_2: CatalogKinds = new Map([...KINDS_1, ['file', { exts: ['fwdl'], class: 'media', opaque: true }]]);

/** The kinds of `catalog-entry/3`: those of `/2`, and a video. */
export const KINDS_3: CatalogKinds = new Map([...KINDS_2, ['video', { exts: ['mp4'], class: 'media' }]]);

/** The kinds of `catalog-entry/4`: those of `/3`, and a picture that is an SVG. */
export const KINDS_4: CatalogKinds = new Map([
  ...KINDS_3,
  ['image', { exts: ['jpg', 'png', 'webp', 'gif', 'avif', 'svg'], class: 'private' }],
]);

/** The kinds of every item: those of the latest schema. */
export const CATALOG_KINDS: CatalogKinds = KINDS_4;

/** The kind an extension belongs to; undefined for an extension of no kind. */
export function kindOfExt(ext: string, kinds: CatalogKinds = CATALOG_KINDS): string | undefined {
  for (const [id, kind] of kinds) if (kind.exts.includes(ext)) return id;
  return undefined;
}

/** Whether a file of this extension is a picture: a small one can be made of it, and a page can show it. */
export const isPictureVersion = ({ ext }: Pick<VersionFacts, 'ext'>): boolean => kindOfExt(ext) === PICTURE_KIND;

/** The class the versions of a kind are stored in; undefined for a kind this engine does not know. */
export const classOfKind = (kind: string): VersionFacts['class'] | undefined => CATALOG_KINDS.get(kind)?.class;
