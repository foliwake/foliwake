// File types of site code (components/, scripts/, styles/): one list for every
// place that captures, releases, serves or watches it (contract
// content-components.md §9, §11 item 10; releases-delivery.md §3.2).
//
// Scripts, stylesheets and JSON (each place keeps its own content type for
// these, unchanged), plus the fonts and images that stylesheets and scripts
// reference: a site's own fonts, icons and backgrounds. Extensions are matched
// as written (lower case), so a release names its files the way the browser
// requests them.

/** Script, stylesheet and data files of site code. */
export const CODE_SOURCE_EXTENSIONS: readonly string[] = Object.freeze(['.js', '.css', '.json']);

/** Fonts and images of site code, with the content type they are released and served with. */
export const CODE_ASSET_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
});

/** Every extension site code may have (sources and assets). */
export const CODE_FILE_EXTENSIONS: readonly string[] = Object.freeze([...CODE_SOURCE_EXTENSIONS, ...Object.keys(CODE_ASSET_TYPES)]);

/** Whether an extension (e.g. ".woff2") is a type of site code. */
export function isCodeExtension(extension: string): boolean {
  return CODE_FILE_EXTENSIONS.includes(extension);
}

/**
 * Extra response headers for a code file: an SVG opened on its own (not as an
 * image) must not run scripts or load anything in the site's origin, so it is
 * sandboxed. Other types need nothing beyond `nosniff`.
 */
export function codeFileHeaders(extension: string): Readonly<Record<string, string>> {
  return extension === '.svg' ? SVG_HEADERS : NO_HEADERS;
}

const SVG_HEADERS: Readonly<Record<string, string>> = Object.freeze({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" });
const NO_HEADERS: Readonly<Record<string, string>> = Object.freeze({});
