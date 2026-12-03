// Deterministic variant encoding. EXIF orientation
// applied, metadata stripped (sharp's default: no EXIF/XMP/IPTC, sRGB, no ICC
// profile), the source format, never upscaled. A finished variant may come
// from the variant cache instead: its key covers every input of the bytes.
import sharp, { type Sharp } from 'sharp';

import type { ImageExtension } from '@foliwake/release-formats/constants';
import { sha256Hex } from '../shared/canonical.js';
import { withPixelBudget } from './limiter.js';
import { variantCacheKey, type VariantCache } from './variant-cache.js';

/** Output (and source) image format. */
export type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif';

// An inspected source (never leaves src/media: it holds the original bytes).
export interface SourceImage {
  ok: true;
  bytes: Buffer;
  digest: string;
  format: ImageFormat;
  ext: ImageExtension;
  contentType: string;
  width: number;
  height: number;
  /** Decoded pixels, every frame of an animation included. */
  pixels: number;
  widths: number[];
}

/** Every library that can change the bytes: sharp, libvips and each bundled codec, sorted by name. */
export function versionsFingerprint(versions: object): string {
  return Object.entries(versions as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, version]) => `${name}-${String(version)}`)
    .join('+');
}

export const SHARP_VERSIONS = versionsFingerprint(sharp.versions);

// Encoder settings per output format. They, the pipeline version (bump it when
// encodeVariant changes) and the sharp/libvips versions are part of every cache key.
const PIPELINE_VERSION = 'v1';
const ENCODER_OPTIONS = Object.freeze({
  jpeg: { quality: 80, mozjpeg: false, progressive: false, chromaSubsampling: '4:2:0' },
  png: { compressionLevel: 9, adaptiveFiltering: false, palette: false },
  webp: { quality: 80, effort: 4 },
  avif: { quality: 50, effort: 4, chromaSubsampling: '4:2:0' },
  gif: { effort: 7 },
} as const);
const ENCODERS: Readonly<Record<ImageFormat, (image: Sharp) => Sharp>> = Object.freeze({
  jpeg: (image) => image.jpeg(ENCODER_OPTIONS.jpeg),
  png: (image) => image.png(ENCODER_OPTIONS.png),
  webp: (image) => image.webp(ENCODER_OPTIONS.webp),
  avif: (image) => image.avif(ENCODER_OPTIONS.avif),
  gif: (image) => image.gif(ENCODER_OPTIONS.gif),
});

/** Deterministic re-encode of one variant (within the process's pixel budget). Throws sharp errors. */
async function encodeVariant(source: SourceImage, width: number, maxPixels: number): Promise<Buffer> {
  const animated = source.format === 'gif';
  let image = sharp(source.bytes, { limitInputPixels: maxPixels, animated, failOn: 'warning' });
  if (!animated) {
    image = image.rotate(); // EXIF orientation
    if (width < source.width) image = image.resize({ width, withoutEnlargement: true });
  }
  return withPixelBudget(source.pixels, () => ENCODERS[source.format](image).toBuffer());
}

/** Who resizes: `cdn` encodes only the source width, under keys of its own (engine keys are unchanged). */
type ResizeMode = 'engine' | 'cdn';

/** Cache key of one variant; `versions` and `options` are overridable for tests only. */
export function variantKeyOf(source: Pick<SourceImage, 'digest' | 'format'>, width: number, { versions = SHARP_VERSIONS, options = ENCODER_OPTIONS[source.format] as unknown, mode = 'engine' as ResizeMode } = {}): string {
  const parts = [PIPELINE_VERSION, versions, options, source.digest, source.format, width];
  return variantCacheKey(mode === 'cdn' ? [...parts, 'cdn-original'] : parts);
}

/** A variant from `cache` when it holds a verified entry, else encoded (and stored). Throws sharp errors. */
export async function variantOf(cache: VariantCache | null, source: SourceImage, width: number, maxPixels: number, mode: ResizeMode = 'engine'): Promise<{ bytes: Buffer; sha256: string; cached: boolean }> {
  const key = variantKeyOf(source, width, { mode });
  const hit = cache ? await cache.read(key, source.ext) : null;
  if (hit) return { ...hit, cached: true };
  const bytes = await encodeVariant(source, width, maxPixels);
  const sha256 = sha256Hex(bytes);
  if (cache) await cache.write(key, source.ext, bytes, sha256);
  return { bytes, sha256, cached: false };
}

/** Full decode used to validate a source without encoding every variant. */
export async function validateDecode(source: SourceImage, maxPixels: number): Promise<void> {
  const animated = source.format === 'gif';
  await withPixelBudget(source.pixels, () => sharp(source.bytes, { limitInputPixels: maxPixels, animated, failOn: 'warning' }).raw().toBuffer());
}
