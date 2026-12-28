// Files that are only ever downloaded (docs/contracts/media-catalog.md §8.1): stored at `media/<sha256>.fwdl`, bytes
// that nobody checked and that a browser must never show or run in the site's origin. One policy for every responder
// and every kind of answer: whoever sends such a file makes its headers here, and whoever holds a file whole in
// memory asks here first and refuses. `.fwdl` is no data file format (data-files.ts) and never becomes one.

/** The stored extension of a file that is only downloaded, whatever extension the author's file had. */
export const DOWNLOAD_ONLY_EXTENSION = '.fwdl';

const NAMES_DOWNLOAD_ONLY = /\.fwdl$/i;

/** Whether a store key, a file name or an extension with its dot names a file that is only downloaded. */
export function isDownloadOnly(name: string): boolean {
  return NAMES_DOWNLOAD_ONLY.test(name);
}

/** No file name in `Content-Disposition`: one address may stand for several names. */
const POLICY: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'application/octet-stream',
  'Content-Disposition': 'attachment',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const POLICY_NAMES: ReadonlySet<string> = new Set(Object.keys(POLICY).map((name) => name.toLowerCase()));

/**
 * The headers of an answer with such a file: a responder's `own` (caching, length, ranges) and the policy. A header of
 * the policy that `own` has too, in any spelling, is dropped, so no responder can loosen or repeat it.
 */
export function downloadOnlyHeaders<T>(own: Readonly<Record<string, T>> = {}): Record<string, T | string> {
  const kept = Object.entries(own).filter(([name]) => !POLICY_NAMES.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...POLICY };
}
