// Query index building: a pure function of
// (the content release's entries, the code release's query.yaml and shell
// `lang`, the media prefix of the channel, the extractor version) to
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
  SITEMAP_LIMITS,
  SITEMAP_TYPE,
  indexKey,
  parseIndexObject,
  sitemapKey,
} from '@foliwake/release-formats/indexes';

import { canonicalBytes, digestBytes } from '../shared/canonical.js';
import { PublishError } from './errors.js';
import {
  DEFAULT_SITEMAP_TARGET,
  type QueryConfig,
  type QueryIndexConfig,
  indexFilter,
  isBuiltInProperty,
  isComputedProperty,
  sitemapTargetOf,
} from '@foliwake/release-formats/query';
import { prefixedMediaUrl } from '@foliwake/release-formats/media-urls';
import { pageFieldCell } from '../content/page-fields.js';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { ContentEntry, IndexManifestEntry, SitemapManifestEntry } from './records.js';

export {
  INDEX_EXTRACTOR_VERSION,
  INDEX_LIMITS,
  INDEX_SCHEMA,
  INDEX_TYPE,
  SITEMAP_LIMITS,
  SITEMAP_TYPE,
  indexKey,
  parseIndexObject,
  sitemapKey,
};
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
  /** The sitemap (query-index.md §3): null when query.yaml declares none or no origin is configured. */
  sitemap: BuiltSitemap | null;
  /** query.yaml declares a sitemap but no `sites[].sitemap.origin` was given: none was built. */
  sitemapWithoutOrigin: boolean;
}

/** A built sitemap: its exact bytes and manifest entry. */
export interface BuiltSitemap {
  bytes: Buffer;
  entry: SitemapManifestEntry;
}

/**
 * Why `value` is not an allowed canonical sitemap origin (null: it is): an
 * `https://` origin without credentials, path (other than `/`), query or fragment.
 */
/** The problems of a site entry's `sitemap` setting (none when absent): `{"origin": "https://…"}` only. */
export function sitemapSettingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return ['"sitemap" must be {"origin": "https://…"}'];
  const problems = Object.keys(value)
    .filter((key) => key !== 'origin')
    .map((key) => `unknown key "sitemap.${key}"`);
  const problem = sitemapOriginProblem((value as { origin?: unknown }).origin);
  return problem ? [...problems, `"sitemap.origin" ${problem}`] : problems;
}

export function sitemapOriginProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'must be an https:// origin such as "https://example.org"';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an https:// origin such as "https://example.org"';
  }
  if (url.protocol !== 'https:') return 'must use https://';
  if (url.username || url.password) return 'must not contain credentials';
  if (url.pathname !== '/' || url.search || url.hash || value.includes('?') || value.includes('#'))
    return 'must be an origin without path, query or fragment';
  return null;
}

/** The normalised origin (`https://host[:port]`, lower-case host, default port removed) of a valid value. */
export function normalizeSitemapOrigin(value: string): string {
  return new URL(value).origin;
}

const xmlEscape = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** The sitemap of the given page paths (in order) under `origin`: one <url><loc> per path, no <lastmod>. */
export function buildSitemap(
  paths: readonly string[],
  origin: string,
  source: string,
  target = DEFAULT_SITEMAP_TARGET,
): BuiltSitemap {
  if (paths.length > SITEMAP_LIMITS.urls)
    throw new PublishError(
      'PUBLISH_INDEX_LIMIT',
      `The sitemap (source index "${source}") would have ${paths.length} URLs; at most ${SITEMAP_LIMITS.urls} are allowed; nothing is truncated.`,
    );
  const urls = paths.map((pagePath) => `<url><loc>${xmlEscape(origin + pagePath)}</loc></url>\n`).join('');
  const bytes = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}</urlset>\n`,
    'utf8',
  );
  if (bytes.byteLength > SITEMAP_LIMITS.bytes)
    throw new PublishError(
      'PUBLISH_INDEX_LIMIT',
      `The sitemap (source index "${source}") is ${bytes.byteLength} bytes; at most ${SITEMAP_LIMITS.bytes} are allowed; nothing is truncated.`,
    );
  const served = target === DEFAULT_SITEMAP_TARGET ? {} : { target };
  return { bytes, entry: { digest: digestBytes(bytes), origin, urls: paths.length, ...served } };
}

/** The inputs the code release contributes: its parsed query.yaml (null: none) and shell `lang`. */
export interface IndexCodeInputs {
  config: QueryConfig | null;
  shellLang: string;
  /**
   * The path before the media URLs of computed properties: `delivery.assetPrefix` on live, '' (the default) for the
   * root of the host, as on preview.
   */
  mediaPrefix?: string;
  /** The shell's `chrome`: its fragment pages are part of other pages, so no index or sitemap lists them. */
  chrome?: SiteChrome;
}

/** The entries an index may list: every page that is not a chrome fragment (site-chrome.ts). */
function listedEntries(entries: Readonly<Record<string, ContentEntry>>, chrome: SiteChrome | undefined) {
  const fragments = fragmentPaths(chrome, entries);
  if (fragments.size === 0) return entries;
  return Object.fromEntries(Object.entries(entries).filter(([pagePath]) => !fragments.has(pagePath)));
}

// The URL of the page image as pages of the channel have it; "" for a page without one.
function pageImageUrl(entry: ContentEntry, mediaPrefix: string): string {
  const { image } = entry.metadata;
  return image === undefined ? '' : prefixedMediaUrl(image, mediaPrefix);
}

// Cell value of one property: a computed or a built-in property, else the page field of that
// name (a list as JSON text); missing values are "".
function cell(property: string, entry: ContentEntry, shellLang: string, mediaPrefix: string): string {
  if (isComputedProperty(property)) return pageImageUrl(entry, mediaPrefix);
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
  mediaPrefix = '',
): { object: IndexObject; bytes: Buffer } {
  const included = indexFilter(index);
  const paths = Object.keys(entries)
    .filter(included)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (paths.length > INDEX_LIMITS.rows)
    throw limitError(index, `would have ${paths.length} rows; at most ${INDEX_LIMITS.rows} are allowed`);
  const rows = paths.map((pagePath) => {
    const entry = entries[pagePath];
    const row = [pagePath, ...index.properties.map((property) => cell(property, entry, shellLang, mediaPrefix))];
    for (let i = 1; i < row.length; i++) {
      if (row[i].length > INDEX_LIMITS.valueChars && codePoints(row[i]) > INDEX_LIMITS.valueChars) {
        throw limitError(
          index,
          `has a ${index.properties[i - 1]} value of ${codePoints(row[i])} characters at ${pagePath}; at most ${INDEX_LIMITS.valueChars} are allowed`,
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

/**
 * Every index of a site release (none when the code has no query.yaml) and
 * its sitemap, built from the `sitemap.source` index under `sitemapOrigin`
 * (normalised; null: no sitemap). Throws PUBLISH_INDEX_LIMIT; nothing is written here.
 */
export function buildIndexes(
  entries: Readonly<Record<string, ContentEntry>>,
  code: IndexCodeInputs,
  sitemapOrigin: string | null = null,
): IndexBuild | null {
  if (code.config === null) return null;
  const pages = listedEntries(entries, code.chrome);
  const indexes: BuiltIndex[] = [];
  const manifest: Record<string, IndexManifestEntry> = {};
  const objects = new Map<string, IndexObject>(); // index name -> object (the sitemap source)
  let total = 0;
  for (const index of code.config.indices) {
    const { object, bytes } = buildIndexObject(index, pages, code.shellLang, code.mediaPrefix);
    total += bytes.byteLength;
    if (total > INDEX_LIMITS.releaseBytes)
      throw limitError(
        index,
        `brings the indexes of this release to ${total} bytes; at most ${INDEX_LIMITS.releaseBytes} are allowed per site release`,
      );
    const entry: IndexManifestEntry = { digest: digestBytes(bytes), rows: object.rows.length, columns: object.columns };
    indexes.push({ target: index.target, name: index.name, bytes, entry });
    manifest[index.target] = entry;
    objects.set(index.name, object);
  }
  const source = code.config.sitemap?.source ?? null;
  let sitemap: BuiltSitemap | null = null;
  if (source !== null && sitemapOrigin !== null) {
    const object = objects.get(source);
    if (!object)
      throw new PublishError(
        'PUBLISH_INDEX_INVALID',
        `sitemap.source names index "${source}", which this query.yaml does not declare.`,
      ); // validated at preparation
    sitemap = buildSitemap(
      object.rows.map((row) => row[0]),
      sitemapOrigin,
      source,
      code.config.sitemap?.target,
    );
    total += sitemap.bytes.byteLength;
    if (total > INDEX_LIMITS.releaseBytes)
      throw new PublishError(
        'PUBLISH_INDEX_LIMIT',
        `The indexes and the sitemap of this release are ${total} bytes; at most ${INDEX_LIMITS.releaseBytes} are allowed per site release; nothing is truncated.`,
      );
  }
  return { indexes, manifest, sitemap, sitemapWithoutOrigin: source !== null && sitemapOrigin === null };
}

type SitemapEntry = SitemapManifestEntry | undefined;

/** The purge scope of a sitemap change (query-index.md §5): its old and new targets, when anything differs. */
export function sitemapScope(before: SitemapEntry, after: SitemapEntry): string[] {
  const [oldTarget, newTarget] = [sitemapTargetOf(before), sitemapTargetOf(after)];
  const isSame = (before?.digest ?? null) === (after?.digest ?? null) && oldTarget === newTarget;
  if (isSame) return [];
  return [...new Set([oldTarget, newTarget].filter((target): target is string => target !== null))];
}
