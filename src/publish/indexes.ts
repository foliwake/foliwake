// Query index building: a pure function of
// (the content release's entries, the code release's query.yaml and shell
// `lang`, the channel and the asset prefix, the extractor version) to
// deterministic index objects. Rows use entry metadata only — no body is read —
// so every new site release rebuilds every index; an unchanged input yields byte-identical bytes and the same
// digest. The publisher (index.ts) uploads the objects create-only at
// `<prefix>indexes/sha256/<hex>` and records the manifest on the site release.
//
// Stored object (`foliwake-index/1`, canonical JSON): the extractor version,
// the columns (`path` first, then the declared properties) and one array of
// string cells per row, ordered by path in code-unit order. The served sheet
// (origin) is derived from it per request page; this object is never served
// as it is.
import {
  COMPUTED_INDEX_EXTRACTOR_VERSION,
  INDEX_EXTRACTOR_VERSION,
  INDEX_LIMITS,
  INDEX_SCHEMA,
  INDEX_TYPE,
  type IndexObject,
  indexKey,
  parseIndexObject,
} from '@foliwake/release-formats/indexes';

import { canonicalBytes, digestBytes } from '../shared/canonical.js';
import { PublishError } from './errors.js';
import {
  type QueryConfig,
  type QueryIndexConfig,
  indexFilter,
  isBuiltInProperty,
  isComputedProperty,
} from '@foliwake/release-formats/query';
import { pageFieldCell } from '../content/page-fields.js';
import { type PictureDelivery, pictureCell } from './index-pictures.js';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { ContentEntry, IndexManifestEntry } from './records.js';

export { INDEX_EXTRACTOR_VERSION, INDEX_LIMITS, INDEX_SCHEMA, INDEX_TYPE, indexKey, parseIndexObject };
export type { IndexObject };

/** One built index: its target, exact bytes and manifest entry. */
export interface BuiltIndex {
  target: string;
  name: string;
  bytes: Buffer;
  entry: IndexManifestEntry;
}

export interface IndexBuild {
  indexes: BuiltIndex[];
  /** By target, for the site release record. */
  manifest: Record<string, IndexManifestEntry>;
}

/** The inputs the code release contributes: its parsed query.yaml (null: none) and shell `lang`. */
export interface IndexCodeInputs {
  config: QueryConfig | null;
  shellLang: string;
  /** How the pictures of computed properties are served; by default from the root of the live host. */
  pictures?: PictureDelivery;
  /** The shell's `chrome`: its fragment pages are part of other pages, so no index lists them. */
  chrome?: SiteChrome;
}

/** The entries an index may list: every page that is not a chrome fragment (site-chrome.ts). */
function listedEntries(entries: Readonly<Record<string, ContentEntry>>, chrome: SiteChrome | undefined) {
  const fragments = fragmentPaths(chrome, entries);
  if (fragments.size === 0) return entries;
  return Object.fromEntries(Object.entries(entries).filter(([pagePath]) => !fragments.has(pagePath)));
}

const LIVE_ROOT: PictureDelivery = Object.freeze({ channel: 'live', assetPrefix: '' });

// Cell value of one property: a computed or a built-in property, else the page field of that
// name (a list as JSON text); missing values are "".
function cell(property: string, entry: ContentEntry, shellLang: string, pictures: PictureDelivery): string {
  if (isComputedProperty(property)) return pictureCell(property, entry, pictures);
  if (!isBuiltInProperty(property)) return pageFieldCell(entry.metadata.fields, property);
  switch (property) {
    case 'id':
      return entry.page_id;
    case 'title':
      return entry.metadata.title ?? '';
    case 'description':
      return entry.metadata.description ?? '';
    case 'lang':
      return entry.metadata.lang ?? shellLang ?? '';
  }
}

const codePoints = (value: string): number => {
  let n = 0;
  for (const _ of value) n++;
  return n;
};

function limitError(index: QueryIndexConfig, message: string): PublishError {
  return new PublishError(
    'PUBLISH_INDEX_LIMIT',
    `Query index "${index.name}" (${index.target}) ${message}; nothing is truncated. Narrow its include/exclude globs or shorten the values.`,
  );
}

/** Whether an index lists a computed property. */
export function listsComputedProperty(index: QueryIndexConfig): boolean {
  return index.properties.some(isComputedProperty);
}

// Only an index with a computed property has the newer version: the bytes of every other one stay as they are.
function extractorOf(index: QueryIndexConfig): number {
  return listsComputedProperty(index) ? COMPUTED_INDEX_EXTRACTOR_VERSION : INDEX_EXTRACTOR_VERSION;
}

/** Builds one index object from entries keyed by path. Throws PUBLISH_INDEX_LIMIT. */
export function buildIndexObject(
  index: QueryIndexConfig,
  entries: Readonly<Record<string, ContentEntry>>,
  shellLang: string,
  pictures = LIVE_ROOT,
): { object: IndexObject; bytes: Buffer } {
  const included = indexFilter(index);
  const paths = Object.keys(entries)
    .filter(included)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (paths.length > INDEX_LIMITS.rows)
    throw limitError(index, `would have ${paths.length} rows; at most ${INDEX_LIMITS.rows} are allowed`);
  const rows = paths.map((pagePath) => {
    const entry = entries[pagePath];
    const row = [pagePath, ...index.properties.map((property) => cell(property, entry, shellLang, pictures))];
    for (let i = 1; i < row.length; i++) {
      if (row[i].length > INDEX_LIMITS.valueChars && codePoints(row[i]) > INDEX_LIMITS.valueChars) {
        throw limitError(
          index,
          // The ID, too: an address does not reach the person who publishes (withoutPaths).
          `has a ${index.properties[i - 1]} value of ${codePoints(row[i])} characters on page "${entry.page_id}" ` +
            `(${pagePath}); at most ${INDEX_LIMITS.valueChars} are allowed`,
        );
      }
    }
    return row;
  });
  const object: IndexObject = {
    schema: INDEX_SCHEMA,
    extractor: extractorOf(index),
    columns: ['path', ...index.properties],
    rows,
  };
  const bytes = canonicalBytes(object);
  if (bytes.byteLength > INDEX_LIMITS.objectBytes)
    throw limitError(index, `is ${bytes.byteLength} bytes; at most ${INDEX_LIMITS.objectBytes} are allowed per index`);
  return { object, bytes };
}

/** Every index of a site release (none when the code has no query.yaml). Throws PUBLISH_INDEX_LIMIT; writes nothing. */
export function buildIndexes(
  entries: Readonly<Record<string, ContentEntry>>,
  code: IndexCodeInputs,
): IndexBuild | null {
  if (code.config === null) return null;
  const pages = listedEntries(entries, code.chrome);
  const indexes: BuiltIndex[] = [];
  const manifest: Record<string, IndexManifestEntry> = {};
  let total = 0;
  for (const index of code.config.indices) {
    const { object, bytes } = buildIndexObject(index, pages, code.shellLang, code.pictures);
    total += bytes.byteLength;
    if (total > INDEX_LIMITS.releaseBytes)
      throw limitError(
        index,
        `brings the indexes of this release to ${total} bytes; at most ${INDEX_LIMITS.releaseBytes} are allowed per site release`,
      );
    const entry: IndexManifestEntry = { digest: digestBytes(bytes), rows: object.rows.length, columns: object.columns };
    indexes.push({ target: index.target, name: index.name, bytes, entry });
    manifest[index.target] = entry;
  }
  return { indexes, manifest };
}
