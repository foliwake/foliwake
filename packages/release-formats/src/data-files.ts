// Data files (a site's `files` setting, releases-delivery.md §3.1): the media type each stored extension is
// served with, and the extra headers of a type. One table for the engine's kinds registry (src/files/kinds.ts)
// and for every origin. Never a type a browser runs or renders as a page: no HTML, SVG, script or WebAssembly.

/** The media type of a stored data file or companion file, by its lowercase extension with the dot. */
export const DATA_FILE_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.geojson': 'application/geo+json',
  '.mp3': 'audio/mpeg',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  // Companion files (a zipped shapefile next to a GeoJSON file): never shown, only downloaded.
  '.zip': 'application/zip',
});

const ATTACHMENT: Readonly<Record<string, string>> = Object.freeze({ 'Content-Disposition': 'attachment' });
const NO_HEADERS: Readonly<Record<string, string>> = Object.freeze({});

/** Extra response headers of a data file type: an archive is always a download, never opened in the page. */
export function dataFileHeaders(extension: string): Readonly<Record<string, string>> {
  return extension === '.zip' ? ATTACHMENT : NO_HEADERS;
}
