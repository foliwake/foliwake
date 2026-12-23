// The whole check of an image original, on a check thread (check-pool/): the image is decoded whole by the same
// library and with the same strictness as the image pipeline (src/media/encode.ts: libvips fails on a warning), within
// the pipeline's pixel budget, and the decoder must find the type the extension names. An original is a still image:
// an animation is refused by its container before anything is decoded (image-animation.ts). An image that passes here
// is one the pipeline can make variants of. What the decode finds of its size are the image's facts (facts.ts);
// nothing of its metadata (EXIF, XMP, IPTC) leaves this module.
//
// Loaded only by the check thread (image.ts imports it on demand), so the engine does not load the decoder to look a
// kind up.
import sharp, { type Metadata } from 'sharp';

import { PIXEL_BUDGET } from '../media/limiter.js';
import type { ByteSource } from './byte-source.js';
import type { ImageFacts } from './facts.js';
import { framesOf } from './image-animation.js';
import { notThisImage } from './image-signature.js';
import type { FileCheck } from './kinds.js';

/** The formats the decoder may report for each canonical extension; AVIF is HEIF with AV1 inside. */
const DECODER_FORMATS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '.jpg': ['jpeg'],
  '.png': ['png'],
  '.gif': ['gif'],
  '.webp': ['webp'],
  '.avif': ['heif', 'avif'],
});

const megapixels = (pixels: number): string => `${(pixels / 1_000_000).toFixed(1)} MP`;

const firstLine = (error: unknown): string => String((error as Error)?.message ?? error).split('\n')[0] ?? '';

function tooManyPixels(label: string, pixels: number): FileCheck {
  const message = `${label} decodes to ${megapixels(pixels)}; the limit is ${megapixels(PIXEL_BUDGET)}.`;
  return { ok: false, code: 'CONTENT_DATA_TOO_LARGE', message, fix: 'Export the image at a smaller size.' };
}

/** Whether the decoder found the type the extension names: an AVIF must hold AV1, not HEVC. */
export function decoderFindsType(ext: string, meta: Pick<Metadata, 'format' | 'compression'>): boolean {
  const formats = DECODER_FORMATS[ext] ?? [];
  if (!formats.includes(meta.format as string)) return false;
  return ext !== '.avif' || meta.compression === 'av1';
}

/** The size as shown: an EXIF orientation of 5 to 8 turns the image a quarter. An original is one frame. */
function factsOf(meta: Metadata): ImageFacts {
  const turned = (meta.orientation ?? 1) >= 5;
  return { width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height, frames: 1 };
}

const hasSize = ({ width, height }: Metadata): boolean =>
  Number.isSafeInteger(width) && Number.isSafeInteger(height) && width >= 1 && height >= 1;

async function readWhole(source: ByteSource): Promise<Buffer> {
  const bytes = Buffer.alloc(source.size);
  await source.readInto(0, bytes);
  return bytes;
}

async function metadataOf(bytes: Buffer): Promise<Metadata | null> {
  try {
    return await sharp(bytes, { limitInputPixels: false }).metadata();
  } catch {
    return null;
  }
}

/** Every pixel decoded; throws what the decoder says when it cannot. */
async function decodeAll(bytes: Buffer): Promise<void> {
  await sharp(bytes, { limitInputPixels: PIXEL_BUDGET, failOn: 'warning', sequentialRead: true }).stats();
}

function animatedOriginal(label: string): FileCheck {
  const message = `${label} is an animation; an original is a still image.`;
  const fix = 'Upload one frame as a still image; animated originals are not taken yet.';
  return { ok: false, code: 'FILE_ORIGINAL_ANIMATED', message, fix };
}

/** Why the container refuses the image before it is decoded: an animation, or a container cut short. */
function containerProblem(ext: string, bytes: Buffer, label: string): FileCheck | null {
  const frames = framesOf(ext, bytes);
  if (frames === 'animated') return animatedOriginal(label);
  return frames === 'damaged' ? notThisImage(ext, label, 'it is cut short or damaged') : null;
}

/** The whole check of an image original with this canonical extension: its facts, or why it is refused. */
export async function decodeImage(ext: string, source: ByteSource, label: string): Promise<FileCheck> {
  const bytes = await readWhole(source);
  const refused = containerProblem(ext, bytes, label);
  if (refused) return refused;
  const meta = await metadataOf(bytes);
  if (meta === null || !decoderFindsType(ext, meta)) return notThisImage(ext, label);
  if (!hasSize(meta)) return notThisImage(ext, label, 'it has no usable dimensions');
  const pixels = meta.width * meta.height;
  if (pixels > PIXEL_BUDGET) return tooManyPixels(label, pixels);
  try {
    await decodeAll(bytes);
  } catch (error) {
    return notThisImage(ext, label, `it cannot be decoded whole (${firstLine(error)})`);
  }
  return { ok: true, facts: { image: factsOf(meta) } };
}
