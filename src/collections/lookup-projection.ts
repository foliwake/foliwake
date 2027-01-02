// A lookup made from one version of its collection (docs/contracts/structured-content.md §5.8): the records of its
// languages and scopes, and the objects that hold them. Only the output's fields are in them. What cannot be built is
// told with its reason, never built in part.
import { buildLookup, type BuiltLookup, LOOKUP_LIMITS, LookupRefused } from '@foliwake/release-formats/lookups';
import { type EntityRow, type LookupOutput, lookupRecords, TabularError } from '@foliwake/tabular-core';

import { type PicturesOf, PicturesRefused, withPictures } from './lookup-pictures.js';
import type { BoundCollection, PageCollection } from './page-entities.js';

export interface RefusedLookup {
  kind: 'refused';
  code: string;
  /** Names records, fields and languages, never a text. */
  message: string;
}

export type LookupProjection = { kind: 'built'; bound: BoundCollection; built: BuiltLookup } | RefusedLookup;

const refusedLookup = (code: string, message: string): RefusedLookup => ({ kind: 'refused', code, message });

/**
 * `item`: the collection as it is now, or at a stored version; both were checked for credentials and marks.
 * `picturesOf`: what the names of catalog items in its records mean.
 */
export async function projectLookup(
  item: PageCollection | undefined,
  output: LookupOutput,
  picturesOf: PicturesOf,
): Promise<LookupProjection> {
  if (item === undefined || item.kind === 'unresolved')
    return refusedLookup('COLLECTION_UNKNOWN', 'its collection was not read');
  if (item.kind === 'unavailable') return refusedLookup(item.code, item.message);
  const { model, collection, version } = item;
  try {
    const named = lookupRecords(
      model,
      collection,
      output,
      version.blobs.rows as unknown as EntityRow[],
      LOOKUP_LIMITS.files,
    );
    const { parts, media } = await withPictures(named, model, picturesOf);
    return { kind: 'built', bound: item, built: buildLookup(parts, output.defaultLanguage, media) };
  } catch (error) {
    if (error instanceof TabularError) return refusedLookup(error.code, error.message);
    if (error instanceof PicturesRefused) return refusedLookup('LOOKUP_PICTURE', error.message);
    if (error instanceof LookupRefused) return refusedLookup('LOOKUP_REFUSED', error.message);
    throw error;
  }
}
