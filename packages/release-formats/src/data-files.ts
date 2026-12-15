// Data files (a site's `files` setting, releases-delivery.md §3.1): the media type each stored extension is
// served with and how it is delivered. One table for the engine's kinds registry (src/files/kinds.ts) and for
// every origin. Never a type a browser runs or renders as a page: no HTML, SVG, script or WebAssembly.

/** How a stored data file is delivered: byte ranges, inline or as a download, and the sandbox CSP. */
export interface DataFileDelivery {
  /** Whether one byte range is answered (`206`); otherwise `Range` is ignored and the whole file is sent. */
  readonly range: boolean;
  readonly disposition: 'inline' | 'attachment';
  /** `Content-Security-Policy: default-src 'none'; sandbox`, for a type a browser could open as a document. */
  readonly sandbox: boolean;
}

/** One stored data file format: its media type and its delivery. */
export interface DataFileFormat {
  readonly type: string;
  readonly delivery: DataFileDelivery;
}

const WHOLE: DataFileDelivery = Object.freeze({ range: false, disposition: 'inline', sandbox: false });
const RANGED: DataFileDelivery = Object.freeze({ range: true, disposition: 'inline', sandbox: false });
const DOWNLOAD: DataFileDelivery = Object.freeze({ range: true, disposition: 'attachment', sandbox: false });

const format = (type: string, delivery: DataFileDelivery): DataFileFormat => Object.freeze({ type, delivery });

/** Every stored data file format, by its lowercase extension with the dot. */
export const DATA_FILE_FORMATS: Readonly<Record<string, DataFileFormat>> = Object.freeze({
  '.geojson': format('application/geo+json', WHOLE),
  '.mp3': format('audio/mpeg', RANGED),
  '.csv': format('text/csv; charset=utf-8', WHOLE),
  '.json': format('application/json', WHOLE),
  '.txt': format('text/plain; charset=utf-8', WHOLE),
  // An indexed file (docs/contracts/indexed-file.md): a reader asks for its index and single blocks by range.
  '.fwix': format('application/vnd.foliwake.fwix', RANGED),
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
