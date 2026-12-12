// The size limits of data files and how a message shows a size.

export const GEOJSON_MAX_BYTES = 5 * 1024 * 1024;
/** The largest MP3 narration file. */
export const AUDIO_MAX_BYTES = 20 * 1024 * 1024;
/** The largest file a generic data link may name (a CSV, JSON or text file). */
export const GENERIC_MAX_BYTES = 5 * 1024 * 1024;
/** The largest companion file (a file prepared for a target, src/files/prepared.ts). */
export const COMPANION_MAX_BYTES = 5 * 1024 * 1024;
/** The largest companion record (`<data file>.companions.json`). */
export const COMPANIONS_RECORD_MAX_BYTES = 64 * 1024;

/** A size in megabytes for a message: one decimal, e.g. `6.2 MB`. */
export function megabytes(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}
