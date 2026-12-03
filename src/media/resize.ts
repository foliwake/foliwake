// Who resizes a site's images: the site setting `media` of the project
// configuration (docs/quickstart.md §2). Deployment configuration, not site
// code:
//   - `engine` (default): Foliwake encodes those of 480, 960 and 1600 px that
//     are below the source width, plus the source width (a GIF: the source
//     width only); `srcset` lists those files.
//   - `cdn`: a CDN (Cloudflare Images on `cdnBase`) resizes. Foliwake encodes
//     each image once, at its source width (metadata stripped, decode
//     validated), and `srcset` lists CDN transform URLs of that one file at
//     the same widths (@foliwake/release-formats/media-urls; cdnBase is parsed
//     by its cdnOrigin, the parser the preview listener uses too).
// The same setting also says how browsers load content images (`media.loading`,
// ImageLoading below): `lazy` (default) or `eager`.
import { cdnOrigin } from '@foliwake/release-formats/media-urls';

/** The resolved setting. */
export type ImageResize = { by: 'engine' } | { by: 'cdn'; cdnBase: string };

const ENGINE_RESIZE: ImageResize = Object.freeze({ by: 'engine' });

/**
 * How browsers load content images (`media.loading`, src/content/render.ts applyImageLoading):
 *   - `lazy` (default): images outside the first section of a page get `loading="lazy"` and
 *     `decoding="async"`; the very first image of the page gets `fetchpriority="high"`.
 *   - `eager`: no loading attributes at all (the browser default: every image is fetched while
 *     the HTML is parsed). For hosts that need every image at once, e.g. offline copies.
 */
export type ImageLoading = 'lazy' | 'eager';

/** `sites[i].media` as written in the file. */
export interface RawMediaSetting {
  resize?: 'engine' | 'cdn';
  cdnBase?: string;
  loading?: ImageLoading;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Problems of `sites[i].media` (absent is the default). Messages start with the quoted field. */
export function mediaSettingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isObject(value)) return ['"media" must be {"resize": "engine"} or {"resize": "cdn", "cdnBase": "https://…"}'];
  const problems = Object.keys(value)
    .filter((key) => key !== 'resize' && key !== 'cdnBase' && key !== 'loading')
    .map((key) => `unknown key "media.${key}"`);
  if (value.loading !== undefined && value.loading !== 'lazy' && value.loading !== 'eager') problems.push('"media.loading" must be "lazy" or "eager"');
  if (value.resize !== undefined && value.resize !== 'engine' && value.resize !== 'cdn') problems.push('"media.resize" must be "engine" or "cdn"');
  if (value.resize === 'cdn') {
    const base = cdnOrigin(value.cdnBase);
    if (!base.ok) problems.push(`"media.cdnBase" ${base.problem}`);
  } else if (value.cdnBase !== undefined) problems.push('"media.cdnBase" is used only with "resize": "cdn"');
  return problems;
}

/** The resolved setting of a valid `sites[i].media`: `cdnBase` as its origin (no trailing slash). */
export function resolveImageResize(value: RawMediaSetting | undefined): ImageResize {
  const base = value?.resize === 'cdn' ? cdnOrigin(value.cdnBase) : null;
  return base?.ok ? Object.freeze({ by: 'cdn', cdnBase: base.origin }) : ENGINE_RESIZE;
}

/** The resolved `media.loading` of a valid `sites[i].media`: `lazy` unless it says `eager`. */
export function resolveImageLoading(value: RawMediaSetting | undefined): ImageLoading {
  return value?.loading === 'eager' ? 'eager' : 'lazy';
}
