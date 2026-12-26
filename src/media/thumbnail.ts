// Small pictures of an original, for the people who manage it: never a public file. WebP at most `size` pixels on the
// long side, orientation applied, metadata stripped (sharp's default), never upscaled. A few at once: each holds a
// whole original in memory while it is read and encoded, so the next one is read only when it has its turn.
import sharp from 'sharp';

import { PIXEL_BUDGET, withPixelBudget } from './limiter.js';

export type ThumbnailProfile = 'grid' | 'detail';

/** The long side of each profile, in pixels. */
const SIZES: Readonly<Record<ThumbnailProfile, number>> = Object.freeze({ grid: 320, detail: 1600 });

/** Raised when the same original gives other bytes. */
export const THUMBNAIL_VERSION = 'thumb-v1';

export const isThumbnailProfile = (name: string): name is ThumbnailProfile => Object.hasOwn(SIZES, name);

const MAX_AT_ONCE = 4;
const waiting: (() => void)[] = [];
let running = 0;

/** Runs `work` when fewer than MAX_AT_ONCE run, first come first served; not at all once `signal` is aborted. */
async function inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (running >= MAX_AT_ONCE) await new Promise<void>((start) => waiting.push(start));
  else running += 1;
  try {
    signal.throwIfAborted();
    return await work();
  } finally {
    // The turn passes to the next one that waits, or is free again.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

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
