// Image variants.
//
// Every image is served only as `sharp` re-encodings of the source: EXIF
// orientation applied, metadata stripped (sharp's default: no EXIF/XMP/IPTC,
// colour converted to sRGB and the ICC profile dropped), same format as the
// source. A vector picture of Media (SVG) is the one exception: it is served as it is (./vector.ts). Widths are 480, 960, 1600 below the oriented original width, plus
// the original width; never upscaled. GIF is one original-size re-encode.
// The untouched original file is never returned by any function here.
//
// Two providers share one variant generator (./encode.ts) and one on-disk
// variant cache format (./variant-cache.ts, keyed by source digest + width +
// sharp/libvips versions + encoder settings; atomic, verified, prunable):
//   - createLocalMediaProvider: dev server. describe() reads metadata and
//     validates decoding without writing anything; variant() generates on
//     demand and caches under cacheDir.
//   - createPublishMediaProvider: publication/preview from a pinned snapshot.
//     describe() generates every variant up front (URLs are content digests
//     of the variant bytes); artifacts() lists them for create-only upload.
//     With `cacheDir`, finished variants come from the same cache as the dev
//     server's (src/media/variant-cache.ts): same keys, same bytes.
//     With `resize: {by: 'cdn'}` (site setting `media`, ./resize.ts) it
//     encodes only the source width (metadata stripped and decoding checked
//     all the same) and describes `srcset` as CDN transform URLs of that file.
import path from 'node:path';

import { localMediaUrl } from '../content/media.js';
import type { FolderNames } from '../shared/folder-names.js';
import { SHARP_VERSIONS, validateDecode, variantOf } from './encode.js';
import {
  type InspectedImage,
  checkLimits,
  checkRelativePath,
  classifySharpError,
  inspect,
  inspectBytes,
  sharpFailure,
} from './inspect.js';
import type { MediaDescription, MediaFailure, MediaLimits, MediaProvider } from './types.js';
import { createVariantCache } from './variant-cache.js';
import { type PictureExtension, describedImage, isPictureExtension } from './vector.js';

export { DEFAULT_LIMITS, IMAGE_SIZES, VARIANT_WIDTHS, variantWidths } from './inspect.js';
export { createPublishMediaProvider } from './publish-provider.js';
export type {
  DescribedImage,
  ImageVariant,
  MediaDescription,
  MediaFailure,
  MediaLimits,
  MediaProvider,
} from './types.js';

export { describedImage, isPictureExtension } from './vector.js';
export type { PictureExtension } from './vector.js';

export type VariantResult =
  { ok: true; bytes: Buffer; contentType: string; ext: PictureExtension } | { ok: false; code: string };

export interface LocalMediaProvider extends MediaProvider {
  readonly kind: 'local';
  readonly cacheDir: string;
  readonly limits: Readonly<MediaLimits>;
  readonly stats: { cacheHits: number; cacheMisses: number };
  variant(request?: { relativePath?: string; width?: number }): Promise<VariantResult>;
  /** The same of bytes that are no file of the content root; `ext` with the dot. */
  variantOfBytes(image: { bytes: Buffer; ext: PictureExtension; width: number }): Promise<VariantResult>;
}

export type { BoundOriginal, MediaArtifact, PublishMediaProvider } from './publish-types.js';

// Description cache shared by local providers: key = digest + limits.
// Values: `{ok: true}` or the error the full decode threw.
const DESCRIBE_MEMO = new Map<string, unknown>();
const DESCRIBE_MEMO_LIMIT = 500;

function remember(key: string, value: unknown): void {
  if (DESCRIBE_MEMO.size >= DESCRIBE_MEMO_LIMIT) {
    const oldest = DESCRIBE_MEMO.keys().next();
    if (!oldest.done) DESCRIBE_MEMO.delete(oldest.value);
  }
  DESCRIBE_MEMO.set(key, value);
}

function decodedOk(validated: unknown): boolean {
  return validated !== null && typeof validated === 'object' && 'ok' in validated && validated.ok === true;
}

const urlFor = (relativePath: string, width: number): string => `${localMediaUrl(relativePath)}?w=${width}`;

interface LocalMediaOptions {
  contentRoot?: string;
  cacheDir?: string;
  limits?: Partial<MediaLimits>;
  /** The folder holds originals of Media, among which are vector pictures; a content folder has none. */
  isOfMedia?: boolean;
}

/**
 * Local development provider.
 *
 * `contentRoot` and `cacheDir` are required absolute paths (checked at run time).
 */
export function createLocalMediaProvider({
  contentRoot,
  cacheDir,
  limits,
  isOfMedia = false,
}: LocalMediaOptions = {}): LocalMediaProvider {
  const isTaken = isOfMedia ? isPictureExtension : undefined;
  if (typeof contentRoot !== 'string' || !path.isAbsolute(contentRoot))
    throw new TypeError('createLocalMediaProvider: `contentRoot` must be absolute');
  if (typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir))
    throw new TypeError('createLocalMediaProvider: `cacheDir` must be absolute');
  const checkedRoot: string = contentRoot; // the checked values, for the functions below
  const cache = createVariantCache({ dir: cacheDir });
  const activeLimits = checkLimits(limits);
  const stats = { cacheHits: 0, cacheMisses: 0 };

  async function describeSource(
    relativePath: string,
    names?: FolderNames,
  ): Promise<{ source: InspectedImage | MediaFailure }> {
    const source = await inspect({ contentRoot: checkedRoot, relativePath, limits: activeLimits, names, isTaken });
    if (!source.ok || source.format === 'svg') return { source };
    const memoKey = `${source.digest}|${source.format}|${activeLimits.maxBytes}|${activeLimits.maxPixels}|${SHARP_VERSIONS}`;
    let validated = DESCRIBE_MEMO.get(memoKey);
    if (!validated) {
      try {
        await validateDecode(source, activeLimits.maxPixels);
        validated = { ok: true };
      } catch (error) {
        validated = error;
      }
      remember(memoKey, validated);
    }
    if (!decodedOk(validated)) return { source: sharpFailure(validated, JSON.stringify(relativePath)) };
    return { source };
  }

  /** The variant of an inspected image; width must be a described one. */
  async function variantFrom(source: InspectedImage | MediaFailure, width: number | undefined): Promise<VariantResult> {
    if (!source.ok) return { ok: false, code: source.code };
    if (width === undefined || !source.widths.includes(width)) return { ok: false, code: 'MEDIA_VARIANT_UNKNOWN' };
    const { contentType, ext } = source;
    if (source.format === 'svg') return { ok: true, bytes: source.bytes, contentType, ext };
    try {
      const { bytes, cached } = await variantOf(cache, source, width, activeLimits.maxPixels);
      if (cached) stats.cacheHits++;
      else stats.cacheMisses++;
      return { ok: true, bytes, contentType, ext };
    } catch (error) {
      stats.cacheMisses++;
      return { ok: false, code: classifySharpError(error).code };
    }
  }

  return {
    kind: 'local',
    cacheDir,
    limits: activeLimits,
    stats,
    async describe(relativePath: string, names?: FolderNames): Promise<MediaDescription> {
      checkRelativePath(relativePath);
      const { source } = await describeSource(relativePath, names);
      if (!source.ok) return { ok: false, code: source.code, message: source.message };
      const files = source.widths.map((width) => ({ width, url: urlFor(relativePath, width) }));
      return describedImage(source, files);
    },
    /** Bytes for GET /media/<relativePath>?w=<width>; width must be a described variant. */
    async variant({ relativePath, width }: { relativePath?: string; width?: number } = {}): Promise<VariantResult> {
      checkRelativePath(relativePath);
      const { source } = await describeSource(relativePath);
      return variantFrom(source, width);
    },
    async variantOfBytes({ bytes, ext, width }): Promise<VariantResult> {
      const source = await inspectBytes({ bytes, ext, label: 'the picture', limits: activeLimits });
      return variantFrom(source, width);
    },
  };
}
