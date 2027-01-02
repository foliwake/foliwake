// A vector picture of Media (an SVG). Nothing is made of it: pages show the file itself, as its author saved it, at
// any size. So it has one stored file, no widths to choose from and no pixels to decode; its text is checked again
// wherever a build is about to show it (src/files/svg/), which also finds its size.
import { type ImageExtension, isImageExtension } from '@foliwake/release-formats/constants';

import { readSvg } from '../files/svg/read-svg.js';
import { SvgRefusal } from '../files/svg/refusal.js';
import { sha256Hex } from '../shared/canonical.js';
import type { DescribedImage, ImageVariant, MediaFailure } from './types.js';

export const VECTOR_EXTENSION = '.svg';

/** What a picture of Media may be: an image of pixels, as beside a page, or a vector picture. */
export type PictureExtension = ImageExtension | typeof VECTOR_EXTENSION;

/** Lowercase, with the dot. */
export const isPictureExtension = (extension: string): extension is PictureExtension =>
  extension === VECTOR_EXTENSION || isImageExtension(extension);

/** An inspected vector picture: the shape of an image of pixels (encode.ts), with its own width as the only one. */
export interface VectorImage {
  ok: true;
  bytes: Buffer;
  digest: string;
  format: 'svg';
  ext: typeof VECTOR_EXTENSION;
  contentType: 'image/svg+xml';
  width: number;
  height: number;
  widths: number[];
}

export function inspectVector(bytes: Buffer, label: string): VectorImage | MediaFailure {
  try {
    const { width, height } = readSvg(bytes);
    const digest = sha256Hex(bytes);
    const file = { bytes, digest, format: 'svg', ext: VECTOR_EXTENSION, contentType: 'image/svg+xml' } as const;
    return { ok: true, ...file, width, height, widths: [width] };
  } catch (error) {
    if (!(error instanceof SvgRefusal)) throw error;
    const code = error.kind === 'too-large' ? 'CONTENT_IMAGE_TOO_LARGE' : 'CONTENT_IMAGE_DECODE';
    return { ok: false, code, message: `Image ${label} cannot be a picture: ${error.message}.` };
  }
}

interface Shown {
  width: number;
  height: number;
  format: string;
}

/** An inspected picture as pages show it. `files`: its files by width, ascending; a vector picture has one. */
export function describedImage({ width, height, format }: Shown, files: ImageVariant[]): DescribedImage {
  const src = files.at(-1)!.url;
  if (format !== 'svg') return { ok: true, width, height, src, srcset: files };
  return { ok: true, width, height, src, srcset: [], stored: files, isVector: true };
}
