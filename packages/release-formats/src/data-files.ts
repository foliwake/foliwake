// Data files (a site's `files` setting, releases-delivery.md §3.1): the media type each stored extension is
// served with and how it is delivered. One table for the engine's kinds registry (src/files/kinds.ts) and for
// every origin. Never a type a browser runs or renders as a page: no HTML, SVG, script or WebAssembly.

const MIB = 1_048_576;

/**
 * The longest range answered of a file that is delivered by ranges only. It holds the largest block or index page
 * an indexed file may have (1,048,679 bytes compressed, indexed-file.md §10), so every part stays readable.
 */
export const LONGEST_RANGE_BYTES = 2 * MIB;

/** How a stored data file is delivered: byte ranges, inline or as a download, and the sandbox CSP. */
export interface DataFileDelivery {
  /** Whether one byte range is answered (`206`); otherwise `Range` is ignored and the whole file is sent. */
  readonly range: boolean;
  /**
   * A file of more bytes is delivered by ranges only (releases-delivery.md §8.6.8): one range with both ends, of at
   * most LONGEST_RANGE_BYTES, and never the whole file. Null: a file of any size is also sent whole.
   */
  readonly rangesOnlyAbove: number | null;
  readonly disposition: 'inline' | 'attachment';
  /** `Content-Security-Policy: default-src 'none'; sandbox`, for a type a browser could open as a document. */
  readonly sandbox: boolean;
  /** Never held whole in memory, whatever its size: a responder that cannot send it in pieces refuses it. */
  readonly streamedOnly?: true;
}

/** One stored data file format: its media type and its delivery. */
export interface DataFileFormat {
  readonly type: string;
  readonly delivery: DataFileDelivery;
}

const INLINE = { disposition: 'inline', sandbox: false } as const;
const WHOLE: DataFileDelivery = Object.freeze({ ...INLINE, range: false, rangesOnlyAbove: null });
const RANGED: DataFileDelivery = Object.freeze({ ...INLINE, range: true, rangesOnlyAbove: null });
// A reader may load an indexed file of up to 8 MiB whole; a larger one it reads block by block.
const INDEXED: DataFileDelivery = Object.freeze({ ...INLINE, range: true, rangesOnlyAbove: 8 * MIB });
const VIDEO: DataFileDelivery = Object.freeze({ ...RANGED, streamedOnly: true });
const DOWNLOAD: DataFileDelivery = Object.freeze({ ...RANGED, disposition: 'attachment' });

const format = (type: string, delivery: DataFileDelivery): DataFileFormat => Object.freeze({ type, delivery });

/** Every stored data file format, by its lowercase extension with the dot. */
export const DATA_FILE_FORMATS: Readonly<Record<string, DataFileFormat>> = Object.freeze({
  '.geojson': format('application/geo+json', WHOLE),
  '.mp3': format('audio/mpeg', RANGED),
  '.mp4': format('video/mp4', VIDEO),
  '.csv': format('text/csv; charset=utf-8', WHOLE),
  '.json': format('application/json', WHOLE),
  '.txt': format('text/plain; charset=utf-8', WHOLE),
  // An indexed file (docs/contracts/indexed-file.md): a reader asks for its index and single blocks by range.
  '.fwix': format('application/vnd.foliwake.fwix', INDEXED),
  // Companion files (a zipped shapefile next to a GeoJSON file): never shown, only downloaded.
  '.zip': format('application/zip', DOWNLOAD),
});

/** The media type of a stored data file or companion file, by its lowercase extension with the dot. */
export const DATA_FILE_TYPES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(DATA_FILE_FORMATS).map(([extension, { type }]) => [extension, type])),
);

const ATTACHMENT = { 'Content-Disposition': 'attachment' };
const SANDBOX = { 'Content-Security-Policy': "default-src 'none'; sandbox" };

/** Extra response headers of a data file type: a download where its delivery says so, the sandbox CSP. */
export function dataFileHeaders(extension: string): Readonly<Record<string, string>> {
  const delivery = DATA_FILE_FORMATS[extension]?.delivery;
  if (delivery === undefined) return {};
  return {
    ...(delivery.disposition === 'attachment' ? ATTACHMENT : {}),
    ...(delivery.sandbox ? SANDBOX : {}),
  };
}

/** Whether a stored file of this extension answers a byte range; any type that is no data file does. */
export function dataFileAcceptsRanges(extension: string): boolean {
  return DATA_FILE_FORMATS[extension]?.delivery.range ?? true;
}

/** Whether a data file of this extension is never held whole in memory, whatever its size. */
export function isStreamedOnly(extension: string): boolean {
  return DATA_FILE_FORMATS[extension]?.delivery.streamedOnly ?? false;
}

/** The size above which a data file of this extension is delivered by ranges only; null when it has no such rule. */
export function rangesOnlyAbove(extension: string): number | null {
  return DATA_FILE_FORMATS[extension]?.delivery.rangesOnlyAbove ?? null;
}

/** Whether a data file of this extension and size is delivered by ranges only, never whole. */
export function isRangesOnly(extension: string, size: number): boolean {
  const limit = rangesOnlyAbove(extension);
  return limit !== null && size > limit;
}
