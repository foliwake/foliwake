// Files that are only ever downloaded (docs/contracts/media-catalog.md §8.1): stored at `media/<sha256>.fwdl`, bytes
// that nobody checked and that a browser must never show or run in the site's origin. One policy for every responder
// and every kind of answer: whoever sends such a file makes its headers here. `.fwdl` is no data file format
// (data-files.ts) and never becomes one. Whoever holds a file whole in memory asks `isNeverHeldWhole` first and
// refuses.
import { isStreamedOnly } from './data-files.js';

/** The stored extension of a file that is only downloaded, whatever extension the author's file had. */
export const DOWNLOAD_ONLY_EXTENSION = '.fwdl';

const NAMES_DOWNLOAD_ONLY = /\.fwdl$/i;

/** Whether a store key, a file name or an extension with its dot names a file that is only downloaded. */
export function isDownloadOnly(name: string): boolean {
  return NAMES_DOWNLOAD_ONLY.test(name);
}

const EXTENSION = /\.[a-z0-9]+$/;

/**
 * Whether the file of a store key, or of an extension with its dot, is never read whole into memory: one that is only
 * downloaded may have any size, and a data format may say it of itself (a video).
 */
export function isNeverHeldWhole(name: string): boolean {
  const [extension = ''] = EXTENSION.exec(name.toLowerCase()) ?? [];
  return isDownloadOnly(name) || isStreamedOnly(extension);
}

/** No file name in `Content-Disposition` by itself: an address by hash may stand for several names. */
const POLICY: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'application/octet-stream',
  'Content-Disposition': 'attachment',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const POLICY_NAMES: ReadonlySet<string> = new Set(Object.keys(POLICY).map((name) => name.toLowerCase()));

/** A name the engine made of an item path and an extension: nothing in it needs quoting or escaping. */
const FILE_NAME = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9]{1,16}$/;

function dispositionOf(fileName: string): string {
  if (!FILE_NAME.test(fileName)) throw new TypeError(`not a file name the engine makes: ${JSON.stringify(fileName)}`);
  return `attachment; filename="${fileName}"`;
}

/**
 * The headers of an answer with such a file: a responder's `own` (caching, length, ranges) and the policy. A header of
 * the policy that `own` has too, in any spelling, is dropped, so no responder can loosen or repeat it. `fileName`: only
 * for an address that names one item and version, which has one name.
 */
export function downloadOnlyHeaders<T>(
  own: Readonly<Record<string, T>> = {},
  fileName: string | null = null,
): Record<string, T | string> {
  const kept = Object.entries(own).filter(([name]) => !POLICY_NAMES.has(name.toLowerCase()));
  const named: Record<string, string> = fileName === null ? {} : { 'Content-Disposition': dispositionOf(fileName) };
  return { ...Object.fromEntries(kept), ...POLICY, ...named };
}
