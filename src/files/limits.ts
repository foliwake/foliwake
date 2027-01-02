// The size limits of the kinds and how a message shows a size. Each kind has a default (the limit of a site that
// sets none) and a ceiling (the default ceiling of an installation, src/files/size-limits.ts).

const MB = 1024 * 1024;

export const GEOJSON_MAX_BYTES = 5 * MB;
export const GEOJSON_CEILING_BYTES = 50 * MB;
/** The default limit of an MP3 narration file. */
export const AUDIO_MAX_BYTES = 20 * MB;
export const AUDIO_CEILING_BYTES = 200 * MB;
/** The default limit of a file of the `text` kind (a CSV, JSON or text file). */
export const TEXT_MAX_BYTES = 5 * MB;
export const TEXT_CEILING_BYTES = 50 * MB;
/** The default limit of an indexed file (`.fwix`); one above WHOLE_VALIDATION_MAX comes in only by pointer. */
export const INDEXED_MAX_BYTES = 100 * MB;
export const INDEXED_CEILING_BYTES = 2048 * MB;
/** The default limit of a video (`.mp4`), as of an indexed file. */
export const VIDEO_MAX_BYTES = 100 * MB;
export const VIDEO_CEILING_BYTES = 2048 * MB;
/** The most record bytes the whole check of a small indexed file unpacks: it may compress a thousand times. */
export const INDEXED_UNPACKED_MAX = 1024 * MB;

/** The most record bytes the whole check of an indexed file of `size` bytes unpacks: more for a large file. */
export const unpackedMaxOf = (size: number): number => Math.max(INDEXED_UNPACKED_MAX, 8 * size);

/**
 * How long the whole check of a large `stream` file may take, its reads from the store included: 3 minutes, as for a
 * small file, and 1 minute more for each 100 MiB. Measured: 2,097,361,688 bytes with 159 million records took 80 s of
 * one laptop core and up to 106 s on a busy one. They get 23 minutes, 13 times that, for a slower and busier server
 * that may also have to hash the object first.
 */
export const largeCheckDeadlineMs = (size: number): number => 180_000 + Math.ceil((60_000 * size) / (100 * MB));
/** The largest source image (the image pipeline's own limit, src/media/index.ts DEFAULT_LIMITS). */
export const IMAGE_MAX_BYTES = 20 * MB;
/** The largest SVG picture on every site: its text is read in one call, and a browser draws it from that text. */
export const SVG_MAX_BYTES = 5 * MB;
/**
 * The largest file a format may check whole. A kind whose check holds the whole file in memory has no higher ceiling;
 * a `stream` format, checked in pieces, is checked above it only after an upload, apart from every request.
 */
export const WHOLE_VALIDATION_MAX = 64 * MB;
/** The largest file that is only downloaded, on every site: 5 GB as storage services count them. */
export const DOWNLOAD_MAX_BYTES = 5_000_000_000;
/** The largest companion file (a file prepared next to a data file, src/files/prepared.ts). */
export const COMPANION_MAX_BYTES = 5 * MB;
/** The largest companion record (`<data file>.companions.json`). */
export const COMPANIONS_RECORD_MAX_BYTES = 64 * 1024;

/** A size in megabytes for a message: one decimal, e.g. `6.2 MB`. */
export function megabytes(bytes: number): string {
  const value = bytes / MB;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}
