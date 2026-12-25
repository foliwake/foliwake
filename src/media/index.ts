// Image variants.
//
// Every image is served only as `sharp` re-encodings of the source: EXIF
// orientation applied, metadata stripped (sharp's default: no EXIF/XMP/IPTC,
// colour converted to sRGB and the ICC profile dropped), same format as the
// source. Widths are 480, 960, 1600 below the oriented original width, plus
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
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import sharp, { type Metadata } from 'sharp';

import { IMAGE_CONTENT_TYPES, isImageExtension, type ImageExtension } from '@foliwake/release-formats/constants';
import { localMediaUrl, resolveMediaFile } from '../content/media.js';
import { sha256Hex } from '../shared/canonical.js';
import { count, phase } from '../observability/timings.js';
import { SHARP_VERSIONS, validateDecode, variantOf, type ImageFormat, type SourceImage } from './encode.js';
import { PIXEL_BUDGET } from './limiter.js';
import { createVariantCache } from './variant-cache.js';
import { cdnImageUrl } from '@foliwake/release-formats/media-urls';
import type { BoundOriginal, MediaArtifact, PublishMediaOptions, PublishMediaProvider } from './publish-types.js';

/** Source size limits (§5.2). */
export interface MediaLimits {
  maxBytes: number;
  maxPixels: number;
}

/** One `srcset` entry: a variant width and its URL. */
export interface ImageVariant {
  width: number;
  url: string;
}

/** A described image: oriented size, the largest variant as `src`, every variant ascending. */
export interface DescribedImage {
  ok: true;
  width: number;
  height: number;
  src: string;
  srcset: ImageVariant[];
  /** The generated files behind `srcset` when they are not its URLs (a CDN resizes); absent: the srcset's own. */
  stored?: ImageVariant[];
}

/** A source image that cannot be used: CONTENT_IMAGE_* code and message. */
export interface MediaFailure {
  ok: false;
  code: string;
  message: string;
}

export type MediaDescription = DescribedImage | MediaFailure;

/** What the content generator needs from a media provider. */
export interface MediaProvider {
  describe(relativePath: string): Promise<MediaDescription>;
}

export type VariantResult = { ok: true; bytes: Buffer; contentType: string } | { ok: false; code: string };

export interface LocalMediaProvider extends MediaProvider {
  readonly kind: 'local';
  readonly cacheDir: string;
  readonly limits: Readonly<MediaLimits>;
  readonly stats: { cacheHits: number; cacheMisses: number };
  variant(request?: { relativePath?: string; width?: number }): Promise<VariantResult>;
}

export type { BoundOriginal, MediaArtifact, PublishMediaProvider } from './publish-types.js';

export const VARIANT_WIDTHS: readonly number[] = Object.freeze([480, 960, 1600]);
export const IMAGE_SIZES = '(max-width: 68rem) 100vw, 68rem';
export const DEFAULT_LIMITS: Readonly<MediaLimits> = Object.freeze({ maxBytes: 20 * 1024 * 1024, maxPixels: PIXEL_BUDGET });

// Source extension → output format, and the decoder format sharp reports for it.
const FORMAT_OF_EXTENSION: Readonly<Record<ImageExtension, ImageFormat>> = Object.freeze({
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.gif': 'gif',
  '.webp': 'webp',
  '.avif': 'avif',
});
const DECODER_FORMATS: Readonly<Record<ImageFormat, readonly string[]>> = Object.freeze({ jpeg: ['jpeg'], png: ['png'], gif: ['gif'], webp: ['webp'], avif: ['heif', 'avif'] });

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB (${bytes} bytes)`;
}

function megapixels(pixels: number): string {
  return `${(pixels / 1_000_000).toFixed(1)} MP`;
}

function tooLarge(message: string): MediaFailure {
  return { ok: false, code: 'CONTENT_IMAGE_TOO_LARGE', message };
}

function undecodable(message: string): MediaFailure {
  return { ok: false, code: 'CONTENT_IMAGE_DECODE', message };
}

function checkLimits(limits: Partial<MediaLimits> | undefined): Readonly<MediaLimits> {
  const merged = { ...DEFAULT_LIMITS, ...(limits ?? {}) };
  for (const key of ['maxBytes', 'maxPixels'] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 1) throw new TypeError(`media: limits.${key} must be a positive integer`);
  }
  return Object.freeze(merged);
}

/** Variant widths for an oriented original width (ascending, never upscaled). */
export function variantWidths(width: number, format: string): number[] {
  if (format === 'gif') return [width];
  return [...VARIANT_WIDTHS.filter((w) => w < width), width];
}

/**
 * Reads and inspects a source image. Never returns the original bytes to a
 * caller outside this module.
 *
 */
async function inspect({ contentRoot, relativePath, limits }: { contentRoot: string; relativePath: string; limits: Readonly<MediaLimits> }): Promise<SourceImage | MediaFailure> {
  const resolved = await resolveMediaFile({ contentRoot, relativePath });
  if (!resolved.ok) return { ok: false, code: resolved.code, message: `Image ${JSON.stringify(relativePath)} cannot be used (${resolved.code}).` };
  // The format comes from the validated reference, not the resolved target:
  // an in-root symlink may point at a file with another or no extension.
  const ext = path.extname(relativePath).toLowerCase();
  // FORMAT_OF_EXTENSION has exactly the image extensions as keys.
  if (!isImageExtension(ext)) {
    return { ok: false, code: 'CONTENT_IMAGE_TYPE', message: `Image ${JSON.stringify(relativePath)} has an unsupported type.` };
  }
  let info;
  try {
    info = await stat(resolved.absolutePath);
  } catch (error) {
    return undecodable(`Image ${JSON.stringify(relativePath)} cannot be read (${errorCode(error) ?? 'error'}).`);
  }
  if (info.size > limits.maxBytes) {
    return tooLarge(`Image ${JSON.stringify(relativePath)} is ${mib(info.size)}; the limit is ${mib(limits.maxBytes)}.`);
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(resolved.absolutePath);
  } catch (error) {
    return undecodable(`Image ${JSON.stringify(relativePath)} cannot be read (${errorCode(error) ?? 'error'}).`);
  }
  return inspectBytes({ bytes, ext, label: JSON.stringify(relativePath), limits });
}

/** The bytes of a source image, its extension with the dot, and how messages name it. */
interface SourceBytes {
  bytes: Buffer;
  ext: ImageExtension;
  label: string;
  limits: Readonly<MediaLimits>;
}

/** Inspects the bytes of a source image, wherever they came from. */
async function inspectBytes({ bytes, ext, label, limits }: SourceBytes): Promise<SourceImage | MediaFailure> {
  const format = FORMAT_OF_EXTENSION[ext];
  if (bytes.length > limits.maxBytes) {
    return tooLarge(`Image ${label} is ${mib(bytes.length)}; the limit is ${mib(limits.maxBytes)}.`);
  }

  let meta: Metadata;
  try {
    meta = await sharp(bytes, { limitInputPixels: false, animated: format === 'gif' }).metadata();
  } catch {
    return undecodable(`Image ${label} is not a decodable image.`);
  }
  if (!DECODER_FORMATS[format].includes(meta.format)) {
    return undecodable(`Image ${label} contains ${String(meta.format).toUpperCase()} data, not ${format.toUpperCase()} as its extension says.`);
  }
  const rawWidth = meta.width;
  const rawHeight = format === 'gif' ? (meta.pageHeight ?? meta.height) : meta.height;
  if (!Number.isInteger(rawWidth) || !Number.isInteger(rawHeight) || rawWidth < 1 || rawHeight < 1) {
    return undecodable(`Image ${label} has no usable dimensions.`);
  }
  // Decoded pixels: every frame of an animation counts.
  const decodedPixels = meta.width * meta.height;
  if (decodedPixels > limits.maxPixels) {
    return tooLarge(`Image ${label} decodes to ${megapixels(decodedPixels)}; the limit is ${megapixels(limits.maxPixels)}.`);
  }
  const swap = format !== 'gif' && (meta.orientation ?? 1) >= 5;
  const width = swap ? rawHeight : rawWidth;
  const height = swap ? rawWidth : rawHeight;
  return {
    ok: true,
    bytes,
    digest: sha256Hex(bytes),
    format,
    ext,
    contentType: IMAGE_CONTENT_TYPES[ext],
    width,
    height,
    pixels: decodedPixels,
    widths: variantWidths(width, format),
  };
}

// Node's `code` of a caught error (ENOENT, …), when it has one.
function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

function classifySharpError(error: unknown): { ok: false; code: string; detail: string } {
  const message = error !== null && typeof error === 'object' && 'message' in error ? error.message : undefined;
  const text = String(message ?? error).split('\n')[0];
  return /pixel limit/i.test(text) ? { ok: false, code: 'CONTENT_IMAGE_TOO_LARGE', detail: text } : { ok: false, code: 'CONTENT_IMAGE_DECODE', detail: text };
}

function sharpFailure(error: unknown, label: string): MediaFailure {
  const failed = classifySharpError(error);
  return failed.code === 'CONTENT_IMAGE_TOO_LARGE'
    ? tooLarge(`Image ${label} exceeds the decoded pixel limit.`)
    : undecodable(`Image ${label} cannot be decoded (${failed.detail}).`);
}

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

function checkRelativePath(relativePath: unknown): asserts relativePath is string {
  if (typeof relativePath !== 'string' || relativePath === '') throw new TypeError('media: `relativePath` must be a non-empty string');
}

/**
 * Local development provider.
 *
 * `contentRoot` and `cacheDir` are required absolute paths (checked at run time).
 */
export function createLocalMediaProvider({ contentRoot, cacheDir, limits }: { contentRoot?: string; cacheDir?: string; limits?: Partial<MediaLimits> } = {}): LocalMediaProvider {
  if (typeof contentRoot !== 'string' || !path.isAbsolute(contentRoot)) throw new TypeError('createLocalMediaProvider: `contentRoot` must be absolute');
  if (typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir)) throw new TypeError('createLocalMediaProvider: `cacheDir` must be absolute');
  const checkedRoot: string = contentRoot; // the checked values, for the functions below
  const cache = createVariantCache({ dir: cacheDir });
  const activeLimits = checkLimits(limits);
  const stats = { cacheHits: 0, cacheMisses: 0 };

  async function describeSource(relativePath: string): Promise<{ source: SourceImage | MediaFailure }> {
    const source = await inspect({ contentRoot: checkedRoot, relativePath, limits: activeLimits });
    if (!source.ok) return { source };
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

  function urlFor(relativePath: string, width: number): string {
    return `${localMediaUrl(relativePath)}?w=${width}`;
  }

  return {
    kind: 'local',
    cacheDir,
    limits: activeLimits,
    stats,
    async describe(relativePath: string): Promise<MediaDescription> {
      checkRelativePath(relativePath);
      const { source } = await describeSource(relativePath);
      if (!source.ok) return { ok: false, code: source.code, message: source.message };
      const largest = source.widths[source.widths.length - 1];
      return {
        ok: true,
        width: source.width,
        height: source.height,
        src: urlFor(relativePath, largest),
        srcset: source.widths.map((w) => ({ width: w, url: urlFor(relativePath, w) })),
      };
    },
    /** Bytes for GET /media/<relativePath>?w=<width>; width must be a described variant. */
    async variant({ relativePath, width }: { relativePath?: string; width?: number } = {}): Promise<VariantResult> {
      checkRelativePath(relativePath);
      const { source } = await describeSource(relativePath);
      if (!source.ok) return { ok: false, code: source.code };
      if (width === undefined || !Number.isInteger(width) || !source.widths.includes(width)) return { ok: false, code: 'MEDIA_VARIANT_UNKNOWN' };
      let variant;
      try {
        variant = await variantOf(cache, source, width, activeLimits.maxPixels);
      } catch (error) {
        stats.cacheMisses++;
        return { ok: false, code: classifySharpError(error).code };
      }
      if (variant.cached) stats.cacheHits++;
      else stats.cacheMisses++;
      return { ok: true, bytes: variant.bytes, contentType: source.contentType };
    },
  };
}

/**
 * Publication / preview provider over a pinned snapshot root. Its keys are `media/<sha256>.<ext>` on both
 * channels: preview and live share one object per variant (contract §2).
 *
 * `contentRoot` is a required absolute path (checked at run time).
 */
export function createPublishMediaProvider({
  contentRoot,
  limits,
  onRead,
  cacheDir,
  resize = { by: 'engine' },
}: PublishMediaOptions = {}): PublishMediaProvider {
  if (typeof contentRoot !== 'string' || !path.isAbsolute(contentRoot)) throw new TypeError('createPublishMediaProvider: `contentRoot` must be absolute');
  const checkedRoot: string = contentRoot; // the checked value, for the functions below
  const activeLimits = checkLimits(limits);
  const cache = cacheDir === undefined ? null : createVariantCache({ dir: cacheDir });
  const described = new Map<string, Promise<MediaDescription>>(); // relativePath -> Promise<description>
  const originals = new Map<string, Promise<MediaDescription>>(); // <sha256><ext> of a catalog version, likewise
  const artifacts = new Map<string, MediaArtifact>(); // key -> {key, bytes, contentType}

  // Opt-in timings: one `media.variants` phase per source image (counts and sizes only).
  function generate(relativePath: string): Promise<MediaDescription> {
    return phase('media.variants', () => generateVariants(relativePath));
  }

  async function generateVariants(relativePath: string): Promise<MediaDescription> {
    const source = await inspect({ contentRoot: checkedRoot, relativePath, limits: activeLimits });
    if (typeof onRead === 'function') onRead(relativePath);
    return variantsOf(source, JSON.stringify(relativePath));
  }

  async function originalVariants({ sha256, ext, label, read }: BoundOriginal): Promise<MediaDescription> {
    const bytes = await read();
    const isBound = sha256Hex(bytes) === sha256;
    if (!isBound) throw new Error(`media: the original of ${label} is not the bytes its version names`);
    return variantsOf(await inspectBytes({ bytes, ext, label, limits: activeLimits }), label);
  }

  async function variantsOf(source: SourceImage | MediaFailure, label: string): Promise<MediaDescription> {
    if (!source.ok) return { ok: false, code: source.code, message: source.message };
    const srcset: ImageVariant[] = [];
    const produced: MediaArtifact[] = [];
    // A CDN resizes: one encode at the source width, the last of `widths`.
    const encoded = resize.by === 'cdn' ? source.widths.slice(-1) : source.widths;
    // Every width at once (bounded by the pixel budget); the first failing width, in order, is reported.
    const variants = await Promise.all(encoded.map((width) => variantOf(cache, source, width, activeLimits.maxPixels, resize.by).catch((error: unknown) => sharpFailure(error, label))));
    for (const [index, width] of encoded.entries()) {
      const variant = variants[index];
      if ('ok' in variant) return { ok: false, code: variant.code, message: variant.message };
      count(variant.cached ? 'media.variants.cached' : 'media.variants.encoded');
      count('media.variants.bytes', variant.bytes.byteLength);
      const name = `media/${variant.sha256}${source.ext}`;
      produced.push({ key: name, bytes: variant.bytes, contentType: source.contentType });
      srcset.push({ width, url: `/${name}` });
    }
    for (const artifact of produced) if (!artifacts.has(artifact.key)) artifacts.set(artifact.key, artifact);
    const src = srcset[srcset.length - 1].url;
    if (resize.by === 'engine') return { ok: true, width: source.width, height: source.height, src, srcset };
    // A CDN resizes: srcset of its transform URLs of the one stored file, at the engine's widths.
    const cdnSrcset = source.widths.map((width) => ({ width, url: cdnImageUrl(resize.cdnBase, width, src) }));
    return { ok: true, width: source.width, height: source.height, src, srcset: cdnSrcset, stored: srcset };
  }

  return {
    kind: 'publish',
    limits: activeLimits,
    describe(relativePath: string): Promise<MediaDescription> {
      checkRelativePath(relativePath);
      let pending = described.get(relativePath);
      if (!pending) {
        pending = generate(relativePath);
        described.set(relativePath, pending);
      }
      return pending.then((value) => structuredClone(value));
    },
    describeOriginal(original: BoundOriginal): Promise<MediaDescription> {
      const key = `${original.sha256}${original.ext}`;
      const pending = originals.get(key) ?? phase('media.variants', () => originalVariants(original));
      originals.set(key, pending);
      return pending.then((value) => structuredClone(value));
    },
    /** Store key for a URL this provider returned (`/media/<hex>.<ext>`). */
    keyForUrl(url: string): string {
      const key = String(url).replace(/^\//, '');
      if (!artifacts.has(key)) throw new Error(`media: ${url} was not generated by this provider`);
      return key;
    },
    artifacts(): MediaArtifact[] {
      return [...artifacts.values()].map(({ key, bytes, contentType }) => ({ key, bytes, contentType }));
    },
  };
}
