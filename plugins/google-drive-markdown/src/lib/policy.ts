// Connector policy shared by the steps of a scan: which images are read, which
// names are hidden, how long a path may be and how many downloads run at once;
// the connector identifiers.

export const GOOGLE_DRIVE_MARKDOWN_ID = 'google-drive-markdown';
export const GOOGLE_DRIVE_MARKDOWN_NORMALIZATION = 'google-drive-markdown/1';

/** The engine's raster image types (the same list as git-markdown). */
export const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
});

/** Validator bound of document/origin paths. */
export const MAX_PATH = 1000;

/** Markdown files downloaded at once in a scan (also the descriptor's concurrentReads). */
export const DOWNLOADS_AT_ONCE = 4;

/** Hidden (connector policy, as git-markdown): ANY segment of the folder-relative path starts with '.'. */
export const isHidden = (relative: string) => relative.split('/').some((segment) => segment.startsWith('.'));
