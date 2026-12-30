// The stored query index and sitemap objects (docs/contracts/releases-delivery.md): their keys, limits and how
// to read them back. Building them stays in the publisher (src/publish/indexes.ts).
import { hexOf } from '@foliwake/versioned-repository/canonical';
import type { KeyPrefix } from '@foliwake/versioned-repository/foliwake-records';

export const INDEX_SCHEMA = 'foliwake-index/1';
/** Version of the row extraction; part of every index object, so a change changes every digest. */
export const INDEX_EXTRACTOR_VERSION = 1;
/** The version of an index that lists a computed property (query-properties.ts). Every other index keeps version 1. */
export const COMPUTED_INDEX_EXTRACTOR_VERSION = 2;
export const INDEX_TYPE = 'application/json';

export const INDEX_LIMITS = Object.freeze({
  rows: 50_000,
  valueChars: 1_000,
  objectBytes: 10 * 1024 * 1024,
  releaseBytes: 50 * 1024 * 1024,
});

/** `<prefix>indexes/sha256/<hex>`: an immutable, content-addressed index object. */
export const indexKey = (digest: string, prefix: KeyPrefix = ''): string =>
  `${prefix}indexes/sha256/${hexOf(digest as `sha256:${string}`)}`;

/** The stored index object. */
export interface IndexObject {
  schema: typeof INDEX_SCHEMA;
  extractor: number;
  columns: string[];
  rows: string[][];
}

export const SITEMAP_TYPE = 'application/xml';
/** The sitemap protocol limits (sitemaps.org): URLs per file and uncompressed bytes. */
export const SITEMAP_LIMITS = Object.freeze({ urls: 50_000, bytes: 50 * 1024 * 1024 });

/** `<prefix>sitemaps/sha256/<hex>`: an immutable, content-addressed sitemap object. */
export const sitemapKey = (digest: string, prefix: KeyPrefix = ''): string =>
  `${prefix}sitemaps/sha256/${hexOf(digest as `sha256:${string}`)}`;

/**
 * Parses stored index bytes (origin, verification): the object, or null when
 * the bytes are not a well-formed `foliwake-index/1` object.
 */
export function parseIndexObject(bytes: Uint8Array): IndexObject | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>; // a JSON object (checked above)
  const { schema, extractor, columns, rows } = record;
  if (
    schema !== INDEX_SCHEMA ||
    typeof extractor !== 'number' ||
    !isStringList(columns) ||
    columns[0] !== 'path' ||
    !Array.isArray(rows)
  )
    return null;
  for (const row of rows) if (!isStringList(row) || row.length !== columns.length) return null;
  return { schema, extractor, columns, rows: rows as string[][] }; // every row checked above
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
