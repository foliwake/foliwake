// The files of the engine's own HTML pages (sign-in, /device): the dashboard's two faces (SIL OFL 1.1, their
// licences next to them) and the plant mark. tools/build.mjs copies them from admin-ui/src/assets into
// dist/page-assets/. The faces are served under PAGE_FONT_PREFIX (the pages allow `font-src 'self'`); each URL
// carries a digest of the file, so a browser may keep it for a year. The mark is inlined (`img-src data:`).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ASSETS_DIR = new URL('../page-assets/', import.meta.url);

/** Under the sign-in adapter's own prefix, so the listener that shows a page also serves its faces. */
export const PAGE_FONT_PREFIX = '/auth/fonts/';

const FONT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'font/woff2',
  'cache-control': 'public, max-age=31536000, immutable',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
});

export interface PageFont {
  family: string;
  /** The weight range of the variable face, as @font-face writes it. */
  weights: string;
  /** Where the pages load it: PAGE_FONT_PREFIX, the face's name and a digest of the file. */
  path: string;
  bytes: Buffer;
}

const FONT_FILES = [
  { family: 'Newsreader', weights: '200 800', name: 'newsreader', file: 'newsreader-latin-opsz-normal.woff2' },
  {
    family: 'Schibsted Grotesk',
    weights: '400 900',
    name: 'schibsted-grotesk',
    file: 'schibsted-grotesk-latin-wght-normal.woff2',
  },
] as const;

const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

function loadFont({ family, weights, name, file }: (typeof FONT_FILES)[number]): PageFont {
  const bytes = readFileSync(new URL(file, ASSETS_DIR));
  return { family, weights, path: `${PAGE_FONT_PREFIX}${name}-${digestOf(bytes)}.woff2`, bytes };
}

let fonts: readonly PageFont[] | undefined;

/** The two faces, read once. */
export function pageFonts(): readonly PageFont[] {
  fonts ??= FONT_FILES.map(loadFont);
  return fonts;
}

/**
 * The answer for a path under PAGE_FONT_PREFIX: one of the two faces by its exact URL, else 404; null for any
 * other path. Nothing is looked up on disk by the requested name.
 */
export function pageFontResponse(method: string, pathname: string): Response | null {
  if (!pathname.startsWith(PAGE_FONT_PREFIX)) return null;
  const font = pageFonts().find((candidate) => candidate.path === pathname);
  if (!font) return new Response('Not found', { status: 404 });
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const headers = { ...FONT_HEADERS, 'content-length': String(font.bytes.length) };
  return new Response(method === 'HEAD' ? null : new Uint8Array(font.bytes), { headers });
}

const markUri = (file: string): string =>
  `data:image/svg+xml,${encodeURIComponent(readFileSync(new URL(file, ASSETS_DIR), 'utf8'))}`;

let marks: { light: string; dark: string } | undefined;

/** The plant mark as data: URIs, for light and dark paper. */
export function pageMarks(): { light: string; dark: string } {
  marks ??= { light: markUri('foliwake-mark-on-light.svg'), dark: markUri('foliwake-mark-on-dark.svg') };
  return marks;
}
