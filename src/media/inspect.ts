// A source image inspected before anything is made of it: its format, its oriented size and its limits, from a file of
// the content root or from bytes that were read elsewhere (the original of a media catalog version). The original
// bytes never leave src/media.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import sharp, { type Metadata } from 'sharp';

import { IMAGE_CONTENT_TYPES, type ImageExtension } from '@foliwake/release-formats/constants';
import { resolveMediaFile } from '../content/media.js';
import { sha256Hex } from '../shared/canonical.js';
import type { FolderNames } from '../shared/folder-names.js';
import type { ImageFormat, SourceImage } from './encode.js';
import { PIXEL_BUDGET } from './limiter.js';
import type { MediaFailure, MediaLimits } from './types.js';
import {
  type PictureExtension,
  VECTOR_EXTENSION,
  type VectorImage,
  inspectVector,
  isPictureExtension,
} from './vector.js';

export const VARIANT_WIDTHS: readonly number[] = Object.freeze([480, 960, 1600]);
export const IMAGE_SIZES = '(max-width: 68rem) 100vw, 68rem';
export const DEFAULT_LIMITS: Readonly<MediaLimits> = Object.freeze({
  maxBytes: 20 * 1024 * 1024,
  maxPixels: PIXEL_BUDGET,
});

// Source extension → output format, and the decoder format sharp reports for it.
const FORMAT_OF_EXTENSION: Readonly<Record<ImageExtension, ImageFormat>> = Object.freeze({
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.gif': 'gif',
  '.webp': 'webp',
  '.avif': 'avif',
});
const DECODER_FORMATS: Readonly<Record<ImageFormat, readonly string[]>> = Object.freeze({
  jpeg: ['jpeg'],
  png: ['png'],
  gif: ['gif'],
  webp: ['webp'],
  avif: ['heif', 'avif'],
});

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

export function checkLimits(limits: Partial<MediaLimits> | undefined): Readonly<MediaLimits> {
  const merged = { ...DEFAULT_LIMITS, ...(limits ?? {}) };
  for (const key of ['maxBytes', 'maxPixels'] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 1)
      throw new TypeError(`media: limits.${key} must be a positive integer`);
  }
  return Object.freeze(merged);
}

/** Variant widths for an oriented original width (ascending, never upscaled). */
export function variantWidths(width: number, format: string): number[] {
  if (format === 'gif' || format === 'svg') return [width];
  return [...VARIANT_WIDTHS.filter((w) => w < width), width];
}

/**
 * Reads and inspects a source image. Never returns the original bytes to a
 * caller outside this module.
 *
 */
export async function inspect({
  contentRoot,
  relativePath,
  limits,
  names,
  isTaken,
}: {
  contentRoot: string;
  relativePath: string;
  limits: Readonly<MediaLimits>;
  /** The folders the reading that asks has listed already. */
  names?: FolderNames | undefined;
  /** Which extensions the folder may have; absent: those of a picture beside a page. */
  isTaken?: ((extension: string) => boolean) | undefined;
}): Promise<InspectedImage | MediaFailure> {
  const resolved = await resolveMediaFile({ contentRoot, relativePath, names, isTaken });
  if (!resolved.ok)
    return {
      ok: false,
      code: resolved.code,
      message: `Image ${JSON.stringify(relativePath)} cannot be used (${resolved.code}).`,
    };
  // The format comes from the validated reference, not the resolved target:
  // an in-root symlink may point at a file with another or no extension.
  const ext = path.extname(relativePath).toLowerCase();
  if (!isPictureExtension(ext)) {
    return {
      ok: false,
      code: 'CONTENT_IMAGE_TYPE',
      message: `Image ${JSON.stringify(relativePath)} has an unsupported type.`,
    };
  }
  let info;
  try {
    info = await stat(resolved.absolutePath);
  } catch (error) {
    return undecodable(`Image ${JSON.stringify(relativePath)} cannot be read (${errorCode(error) ?? 'error'}).`);
  }
  if (info.size > limits.maxBytes) {
    return tooLarge(
      `Image ${JSON.stringify(relativePath)} is ${mib(info.size)}; the limit is ${mib(limits.maxBytes)}.`,
    );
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
  ext: PictureExtension;
  label: string;
  limits: Readonly<MediaLimits>;
}

type PixelBytes = SourceBytes & { ext: ImageExtension };

/** An image of pixels, of which variants are made, or a vector picture. */
export type InspectedImage = SourceImage | VectorImage;

/** Inspects the bytes of a source image, wherever they came from. */
export async function inspectBytes(source: SourceBytes): Promise<InspectedImage | MediaFailure> {
  const { bytes, ext, label, limits } = source;
  if (bytes.length > limits.maxBytes) {
    return tooLarge(`Image ${label} is ${mib(bytes.length)}; the limit is ${mib(limits.maxBytes)}.`);
  }
  return ext === VECTOR_EXTENSION ? inspectVector(bytes, label) : inspectPixels({ ...source, ext });
}

async function inspectPixels({ bytes, ext, label, limits }: PixelBytes): Promise<SourceImage | MediaFailure> {
  const format = FORMAT_OF_EXTENSION[ext];
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { limitInputPixels: false, animated: format === 'gif' }).metadata();
  } catch {
    return undecodable(`Image ${label} is not a decodable image.`);
  }
  if (!DECODER_FORMATS[format].includes(meta.format)) {
    return undecodable(
      `Image ${label} contains ${String(meta.format).toUpperCase()} data, not ${format.toUpperCase()} as its extension says.`,
    );
  }
  const rawWidth = meta.width;
  const rawHeight = format === 'gif' ? (meta.pageHeight ?? meta.height) : meta.height;
  if (!Number.isInteger(rawWidth) || !Number.isInteger(rawHeight) || rawWidth < 1 || rawHeight < 1) {
    return undecodable(`Image ${label} has no usable dimensions.`);
  }
  // Decoded pixels: every frame of an animation counts.
  const decodedPixels = meta.width * meta.height;
  if (decodedPixels > limits.maxPixels) {
    return tooLarge(
      `Image ${label} decodes to ${megapixels(decodedPixels)}; the limit is ${megapixels(limits.maxPixels)}.`,
    );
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
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function classifySharpError(error: unknown): { ok: false; code: string; detail: string } {
  const message = error !== null && typeof error === 'object' && 'message' in error ? error.message : undefined;
  const text = String(message ?? error).split('\n')[0];
  return /pixel limit/i.test(text)
    ? { ok: false, code: 'CONTENT_IMAGE_TOO_LARGE', detail: text }
    : { ok: false, code: 'CONTENT_IMAGE_DECODE', detail: text };
}

export function sharpFailure(error: unknown, label: string): MediaFailure {
  const failed = classifySharpError(error);
  return failed.code === 'CONTENT_IMAGE_TOO_LARGE'
    ? tooLarge(`Image ${label} exceeds the decoded pixel limit.`)
    : undecodable(`Image ${label} cannot be decoded (${failed.detail}).`);
}

export function checkRelativePath(relativePath: unknown): asserts relativePath is string {
  if (typeof relativePath !== 'string' || relativePath === '')
    throw new TypeError('media: `relativePath` must be a non-empty string');
}
