// The kinds of catalog items (docs/contracts/media-catalog.md §4.1, §8): the engine's kinds registry, read as the
// extensions of each kind and the class its versions are stored in. An image original is private (only variants
// made from it are delivered); every other kind is delivered as it is.
import { FILE_KINDS } from '../../files/kinds.js';
import type { VersionFacts } from '../journal/types.js';

export interface CatalogKind {
  exts: readonly string[];
  class: VersionFacts['class'];
}

function kindsOfRegistry(): ReadonlyMap<string, CatalogKind> {
  const kinds = new Map<string, CatalogKind>();
  for (const kind of FILE_KINDS) {
    const exts = Object.freeze(kind.formats.map((format) => format.ext.slice(1)));
    kinds.set(kind.id, Object.freeze({ exts, class: kind.variants === 'image' ? 'private' : 'media' }));
  }
  return kinds;
}

/** The kinds by id; a Map, so no inherited name such as `toString` is a kind. */
export const CATALOG_KINDS: ReadonlyMap<string, CatalogKind> = kindsOfRegistry();

/** The kind an extension belongs to; undefined for an extension of no kind. */
export function kindOfExt(ext: string): string | undefined {
  for (const [id, kind] of CATALOG_KINDS) if (kind.exts.includes(ext)) return id;
  return undefined;
}
