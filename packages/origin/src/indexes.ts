// Query index wire contract (docs/contracts/releases-delivery.md): pagination
// parameters, the EDS single-sheet JSON, the per-representation ETag and RFC
// 9110 conditional matching. Pure functions; the routes are in server.ts.
import { canonicalBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';
import type { IndexObject } from '@foliwake/release-formats/indexes';

/** Version of the sheet serialisation below; part of every index ETag. */
export const SHEET_SERIALIZER_VERSION = 1;
export const DEFAULT_SHEET_LIMIT = 1000;
/** Foliwake policy (EDS documents the default, not a maximum). */
export const MAX_SHEET_LIMIT = 1000;

const OFFSET = /^[0-9]{1,9}$/;
// Decimal digits (zero padding allowed); the value is checked against 1–MAX_SHEET_LIMIT.
const LIMIT = /^[0-9]{1,9}$/;

export type SheetParams =
  | { offset: number; limit: number; problem?: undefined }
  | { problem: string; offset?: undefined; limit?: undefined };

/**
 * `offset` (decimal digits, at most 9, default 0) and `limit` (decimal, 1 to
 * MAX_SHEET_LIMIT, default DEFAULT_SHEET_LIMIT) from the raw query string
 * (without `?`). Repeated or malformed values are a problem (400); unknown
 * parameters are ignored.
 */
export function sheetParams(query: string): SheetParams {
  const params = new URLSearchParams(query);
  const offsets = params.getAll('offset');
  const limits = params.getAll('limit');
  if (offsets.length > 1 || limits.length > 1) {
    return { problem: 'offset and limit may each be given at most once' };
  }
  let offset = 0;
  let limit = DEFAULT_SHEET_LIMIT;
  if (offsets.length === 1) {
    if (!OFFSET.test(offsets[0])) return { problem: 'offset must be a decimal integer of at most 9 digits' };
    offset = Number(offsets[0]);
  }
  if (limits.length === 1) {
    if (!LIMIT.test(limits[0])) {
      return { problem: `limit must be a decimal integer from 1 to ${MAX_SHEET_LIMIT}` };
    }
    limit = Number(limits[0]);
    if (limit < 1 || limit > MAX_SHEET_LIMIT) {
      return { problem: `limit must be a decimal integer from 1 to ${MAX_SHEET_LIMIT}` };
    }
  }
  return { offset, limit };
}

/** The ETag of one representation: index digest, normalised offset and limit, serializer version. */
export function sheetEtag(digest: string, offset: number, limit: number): string {
  return `"q1-${sha256Hex(canonicalBytes({ digest, offset, limit, serializer: SHEET_SERIALIZER_VERSION }))}"`;
}

/**
 * The sheet of one page: `{total, offset, limit, columns, data, ":type"}`,
 * `limit` being the number of rows returned and every row an object in
 * column order. Deterministic bytes for the same object and parameters.
 */
export function sheetBytes(index: IndexObject, offset: number, limit: number): Buffer {
  const rows = index.rows.slice(offset, offset + limit);
  const data = rows.map((row) => {
    const item: Record<string, string> = {};
    index.columns.forEach((column, i) => {
      item[column] = row[i];
    });
    return item;
  });
  const sheet = {
    total: index.rows.length,
    offset,
    limit: rows.length,
    columns: index.columns,
    data,
    ':type': 'sheet',
  };
  return Buffer.from(JSON.stringify(sheet), 'utf8');
}

/**
 * RFC 9110 §13.1.2 If-None-Match against the current entity tag, weak
 * comparison: `*` matches any current representation; otherwise a list of
 * entity tags. A malformed header matches nothing (the full response is sent).
 */
export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  if (value.trim() === '*') return true;
  const opaque = etag.replace(/^W\//, '');
  // Empty list elements are allowed (RFC 9110 §5.6.1): commas and spaces between tags are skipped.
  const tag = /[\s,]*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")\s*(?:,|$)/y;
  let at = 0;
  let matched = false;
  while (at < value.length && !/^[\s,]*$/.test(value.slice(at))) {
    tag.lastIndex = at;
    const found = tag.exec(value);
    if (!found) return false;
    if (found[1] === opaque) matched = true;
    at = tag.lastIndex;
  }
  return matched;
}
