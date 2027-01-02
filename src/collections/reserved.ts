// Collection inputs are private (docs/contracts/structured-content.md §5.3): the content-root-relative paths of the
// tables a code release's collections read, which a page may not link as data files. A build of a working folder
// or a pinned snapshot refuses such a link (CONTENT_DATA_IS_COLLECTION_INPUT).
import type { DataSettings } from '../files/kinds.js';
import type { CollectionSite } from '@foliwake/tabular-core';

/**
 * The reserved paths of a content root. A combined root holds each source under `<source>/`; a single-source root
 * is one source, so every collection's path is reserved there (a collection of another source reads nothing from
 * it anyway, and reserving more never publishes more).
 */
export function reservedInputs(site: CollectionSite | null, sourceRoots: readonly string[] | null): string[] {
  const collections = [...(site?.collections.values() ?? [])];
  if (sourceRoots === null) return collections.map((c) => c.from.path);
  return collections.filter((c) => sourceRoots.includes(c.from.source)).map((c) => `${c.from.source}/${c.from.path}`);
}

/** The data setting of a build with its reserved paths; unchanged when there are none. */
export function withReserved(
  data: DataSettings,
  reserved: readonly string[],
  roots: readonly string[] = [],
): DataSettings {
  if (!reserved.length && !roots.length) return data;
  return {
    ...data,
    ...(reserved.length ? { reserved: [...new Set([...(data.reserved ?? []), ...reserved])].sort() } : {}),
    ...(roots.length ? { reservedRoots: [...new Set([...(data.reservedRoots ?? []), ...roots])].sort() } : {}),
  };
}
