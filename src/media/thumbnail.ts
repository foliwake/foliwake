// Small pictures of an original, for the people who manage it: never a public file. WebP at most `size` pixels on the
// long side, orientation applied, metadata stripped (sharp's default), never upscaled. A few at once: each holds a
// whole original in memory while it is read and encoded, so the next one is read only when it has its turn.
import sharp from 'sharp';

import { turns } from '../shared/turns.js';
import { PIXEL_BUDGET, withPixelBudget } from './limiter.js';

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

/** The thumbnail of the original that `read` gives, which is read only when there is room for it. */
export function encodeThumbnail(
  read: () => Promise<Buffer>,
  { profile, signal }: { profile: ThumbnailProfile; signal: AbortSignal },
): Promise<Buffer> {
  return inTurn(signal, async () => encode(await read(), SIZES[profile]));
}
