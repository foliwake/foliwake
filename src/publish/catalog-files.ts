// The files of the media catalog that a page links, in its entry (docs/contracts/media-catalog.md §7.2): each bound
// version of the class `media` is a row of `metadata.files` under `asset:~<id>@<n>`, and its key is in `media`. Nothing
// is uploaded: the bytes are where the upload into the catalog put them. A row is told from the page's own data files
// by the bound version it matches, never by its hash: a data file of the page may hold the same bytes and stays one.
import { DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';

import { ASSET_SCHEME, type AssetVersion, type PageAssetUse } from '../content/page-assets.js';
import { dataKey } from './data-keys.js';
import type { ContentEntry, EntryDataFile } from './records.js';

const ROW = `${ASSET_SCHEME}~`;

const rowName = (bound: string): string => `${ROW}${bound}`;

function rowOf({ sha256, ext, kind, bytes }: AssetVersion): EntryDataFile {
  return { sha256, ext, kind, type: DATA_FILE_TYPES[`.${ext}`] ?? 'application/octet-stream', bytes };
}

export interface CatalogFiles {
  files: Record<string, EntryDataFile>;
  keys: string[];
}

/** The rows and keys of a page's linked files of the catalog; none for a page that links no such file. */
export function catalogFilesOf(assets: Pick<PageAssetUse, 'versions'> | undefined): CatalogFiles {
  const linked = Object.entries(assets?.versions ?? {}).filter(([, version]) => version.class === 'media');
  return {
    files: Object.fromEntries(linked.map(([bound, version]) => [rowName(bound), rowOf(version)])),
    keys: [...new Set(linked.map(([, { sha256, ext }]) => dataKey(sha256, ext)))],
  };
}

type Files = [name: string, file: EntryDataFile][];

/** The rows of an entry's `metadata.files`: those of the catalog, and the page's own data files. */
export function splitFiles({ metadata }: Pick<ContentEntry, 'metadata'>): { catalog: Files; own: Files } {
  const versions = metadata.assets?.versions ?? {};
  const isOfCatalog = ([name, { sha256, ext }]: Files[number]): boolean => {
    if (!name.startsWith(ROW)) return false;
    const bound = name.slice(ROW.length);
    const version = Object.hasOwn(versions, bound) ? versions[bound] : undefined;
    return version?.class === 'media' && version.sha256 === sha256 && version.ext === ext;
  };
  const rows: Files = Object.entries(metadata.files ?? {});
  return { catalog: rows.filter(isOfCatalog), own: rows.filter((row) => !isOfCatalog(row)) };
}

/** A file of the catalog that a release links, once for each key. Kept with an operation, for its recovery. */
export interface LinkedFile {
  /** Its row in `metadata.files`, of the first page that links it. */
  name: string;
  sha256: string;
  ext: string;
  bytes: number;
  pages: string[];
}

/** The files of the catalog that the entries link. */
export function linkedFilesOf(entries: Iterable<ContentEntry>): LinkedFile[] {
  const files = new Map<string, LinkedFile>();
  for (const entry of entries) {
    for (const [name, { sha256, ext, bytes }] of splitFiles(entry).catalog) {
      const key = dataKey(sha256, ext);
      const file = files.get(key) ?? { name, sha256, ext, bytes, pages: [] };
      file.pages.push(entry.page_id);
      files.set(key, file);
    }
  }
  return [...files.values()];
}

/** The keys of the entries that are files of the catalog. */
export const catalogKeysOf = (entries: Iterable<ContentEntry>): ReadonlySet<string> =>
  new Set(linkedFilesOf(entries).map(({ sha256, ext }) => dataKey(sha256, ext)));
