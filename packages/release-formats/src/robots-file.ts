// The robots.txt of a site: the file of that name at the root of the site code, captured with a code release like
// site.yaml (git.ts CODE_ROOT_FILES) and served on live at /robots.txt (docs/contracts/releases-delivery.md §3.8). A
// site without the file has no such route, and answers there as it always did.

export const ROBOTS_FILE = 'robots.txt';
export const ROBOTS_PATH = '/robots.txt';

/** What the large search engines read of a robots.txt at most; a longer one is refused when the code is prepared. */
export const ROBOTS_MAX_BYTES = 500 * 1024;

/** Whether a code release with these files has a robots.txt. */
export function listsRobotsFile(files: Readonly<Record<string, unknown>>): boolean {
  return Object.hasOwn(files, ROBOTS_FILE);
}

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Why these bytes cannot be the robots.txt of a code release; null: they can. An empty file allows everything. */
export function robotsFileProblem(bytes: Uint8Array): string | null {
  if (bytes.length > ROBOTS_MAX_BYTES) {
    return `${ROBOTS_FILE} has ${bytes.length} bytes; search engines read at most ${ROBOTS_MAX_BYTES}`;
  }
  return isUtf8(bytes) ? null : `${ROBOTS_FILE} must be text in UTF-8`;
}

// A line of the file that names a sitemap, in any spelling of the word that crawlers accept.
const SITEMAP_LINE = /^[ \t]*sitemap[ \t]*:/im;

/** Whether the file names a sitemap itself: then nothing is added to it. */
export function namesSitemap(file: Uint8Array): boolean {
  return SITEMAP_LINE.test(new TextDecoder().decode(file));
}

/**
 * The robots.txt as it is served. `sitemapUrl`: the address of the site's sitemap when anybody may read it at this
 * moment, else null. It becomes the last line of a file that names no sitemap of its own; any other file is served as
 * it is, byte for byte.
 */
export function robotsBody(file: Uint8Array, sitemapUrl: string | null): Uint8Array {
  if (sitemapUrl === null || namesSitemap(file)) return file;
  const endsLine = file.length === 0 || file[file.length - 1] === 0x0a;
  const line = new TextEncoder().encode(`${endsLine ? '' : '\n'}Sitemap: ${sitemapUrl}\n`);
  const body = new Uint8Array(file.length + line.length);
  body.set(file);
  body.set(line, file.length);
  return body;
}
