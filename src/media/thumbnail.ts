// Small pictures of an original, for the people who manage it: never a public file. WebP at most `size` pixels on the
// long side, orientation applied, metadata stripped (sharp's default), never upscaled. A few at once: each holds a
// whole original in memory while it is read and encoded, so the next one is read only when it has its turn. Of a
// vector picture there is none: it is sent itself, and never drawn here.
import sharp from 'sharp';

import { turns } from '../shared/turns.js';
import { PIXEL_BUDGET, withPixelBudget } from './limiter.js';
import { VECTOR_EXTENSION } from './vector.js';

export type ThumbnailProfile = 'grid' | 'detail';

/** The long side of each profile, in pixels. */
const SIZES: Readonly<Record<ThumbnailProfile, number>> = Object.freeze({ grid: 320, detail: 1600 });

/** Raised when the same original gives other bytes. */
export const THUMBNAIL_VERSION = 'thumb-v1';

export const isThumbnailProfile = (name: string): name is ThumbnailProfile => Object.hasOwn(SIZES, name);

const inTurn = turns(4);

async function encode(original: Buffer, size: number): Promise<Buffer> {
  const image = sharp(original, { limitInputPixels: PIXEL_BUDGET, failOn: 'warning' });
  const { width, height } = await image.metadata();
  const box = { width: size, height: size, fit: 'inside', withoutEnlargement: true } as const;
  return withPixelBudget(width * height, () => image.rotate().resize(box).webp({ quality: 80 }).toBuffer());
}

/** The extension of the thumbnail of an original with the extension `ext`, both with the dot: its type follows. */
export const thumbnailExtension = (ext: string): '.webp' | '.svg' => (ext === VECTOR_EXTENSION ? ext : '.webp');

interface ThumbnailWanted {
  profile: ThumbnailProfile;
  /** The extension of the original, with the dot. */
  ext: string;
  signal: AbortSignal;
}

/** The thumbnail of the original that `read` gives, which is read only when there is room for it. */
export function thumbnailBytes(
  read: () => Promise<Buffer>,
  { profile, ext, signal }: ThumbnailWanted,
): Promise<Buffer> {
  return inTurn(signal, async () => (ext === VECTOR_EXTENSION ? read() : encode(await read(), SIZES[profile])));
}
