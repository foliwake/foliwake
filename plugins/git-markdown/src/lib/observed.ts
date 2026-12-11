// The Drive image versions a page was built from, as PageResult `observed`: `drive_art_<n>` values, each a
// JSON list of [path, fileId, sha256, md5, size, headRevisionId]. The engine stores them with the snapshot
// item, so the snapshot names the exact Drive files a preview showed and a publication of it delivers.
import { createHash } from 'node:crypto';

import type { ObservedValues, OperationContext } from 'foliwake/plugin-api';

import { type ArtKeys, parseArtHandle } from './art-keys.js';
import type { DriveImage } from './drive-files.js';
import type { DriveImages } from './drive-images.js';

type Row = Array<string | number | null>;

/** Observed keys of one page: `drive_art_1` … */
const OBSERVED_PREFIX = 'drive_art_';
const MAX_OBSERVED_KEYS = 30;
const MAX_OBSERVED_VALUE = 8000;

/** One observed row: [handle, fileId, sha256, md5, size, headRevisionId]. */
function rowOf(handle: string, image: DriveImage): Row {
  const { id, sha256, md5, size, headRevision } = image;
  return [handle, id, sha256, md5, size, headRevision];
}

/** The rows of the art key variants among `handles` (`art:<variant>:<key>`), and of their library file. */
async function keyRows(keys: ArtKeys, op: OperationContext, handles: readonly string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const handle of handles) {
    const parsed = parseArtHandle(handle);
    const resolved = parsed ? await keys.resolve(op, parsed.key) : null;
    const variant = resolved?.ok ? resolved.variants.find((v) => v.variant === parsed?.variant) : undefined;
    if (variant) rows.push(rowOf(handle, variant.image));
  }
  const library = rows.length > 0 ? await keys.library(op) : null;
  if (library) rows.push(rowOf('library', library));
  return rows;
}

/** Rows packed into lists whose JSON stays within MAX_OBSERVED_VALUE characters. */
function chunked(rows: Row[]): Row[][] {
  const out: Row[][] = [];
  let current: Row[] = [];
  for (const row of rows) {
    const fits = JSON.stringify([...current, row]).length <= MAX_OBSERVED_VALUE;
    if (!fits && current.length > 0) {
      out.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** The rows of the page's Drive images below the art prefix that resolve in this scan. */
async function pathRows(art: DriveImages, op: OperationContext, handles: readonly string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const handle of handles.filter((h) => art.owns(h))) {
    const found = await art.resolve(op, handle);
    if (!found.ok) continue;
    rows.push(rowOf(handle, found.image));
  }
  return rows;
}

/**
 * The observed values of a page; undefined when the page has no Drive image.
 * @param handles the page's media handles
 * @param keys the art keys of the scan: their variants and the library file are recorded too
 */
export async function observedOf(
  art: DriveImages,
  op: OperationContext,
  handles: readonly string[],
  keys: ArtKeys | null = null,
): Promise<ObservedValues | undefined> {
  const rows = await pathRows(art, op, handles);
  rows.push(...(keys ? await keyRows(keys, op, handles) : []));
  if (rows.length === 0) return undefined;
  const chunks = chunked(rows);
  if (chunks.length <= MAX_OBSERVED_KEYS) {
    return Object.fromEntries(chunks.map((chunk, i) => [`${OBSERVED_PREFIX}${i + 1}`, JSON.stringify(chunk)]));
  }
  // Too many images to list: their digest still pins them (an unrealistic page, kept bounded).
  const all = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  return { [`${OBSERVED_PREFIX}digest`]: `sha256:${all}`, [`${OBSERVED_PREFIX}count`]: String(rows.length) };
}
