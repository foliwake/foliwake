// Whether two picture files show the same picture: Google's DOCX import re-encodes inserted images (owner pilot,
// 2026-11-20: same size and alt text, other bytes), so `drive to-docs` compares decoded pixels, not bytes.
// Identical RGBA pixels are the same picture; otherwise a re-encode that changes pixel values a little (a colour
// profile dropped, a lossy step) is the same while its PSNR is at least MIN_PSNR. Another size, lost
// transparency or a visible change is a different picture.
import sharp from 'sharp';

export interface PictureVerdict {
  same: boolean;
  /** what the comparison found, for the report */
  detail: string;
}

/** The lowest PSNR (dB) still "the same picture": invisible differences only (a visible edit is far below). */
export const MIN_PSNR = 45;

interface Pixels {
  data: Buffer;
  width: number;
  height: number;
}

const pixelsOf = async (bytes: Uint8Array): Promise<Pixels> => {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

/** The verdict for two picture files (the lesson's, the document's). */
export async function comparePictures(markdown: Uint8Array, document: Uint8Array): Promise<PictureVerdict> {
  const [a, b] = await Promise.all([pixelsOf(markdown), pixelsOf(document)]);
  if (a.width !== b.width || a.height !== b.height) {
    return { same: false, detail: `a different size: ${a.width}×${a.height} in Markdown, ${b.width}×${b.height} in the document` };
  }
  if (a.data.equals(b.data)) return { same: true, detail: 'pixels identical' };
  const { psnr, maxDelta, alphaChanged } = measure(a.data, b.data);
  const numbers = `PSNR ${psnr.toFixed(1)} dB, largest channel change ${maxDelta}`;
  if (alphaChanged) return { same: false, detail: `transparency changed (${numbers})` };
  return psnr >= MIN_PSNR ? { same: true, detail: `pixels nearly identical (${numbers})` } : { same: false, detail: `a different picture (${numbers})` };
}

/** PSNR over the colour channels, the largest channel change, and whether any alpha value changed. */
function measure(a: Buffer, b: Buffer): { psnr: number; maxDelta: number; alphaChanged: boolean } {
  let squares = 0;
  let maxDelta = 0;
  let alphaChanged = false;
  for (let i = 0; i < a.length; i += 1) {
    const delta = Math.abs((a[i] as number) - (b[i] as number));
    if (i % 4 === 3) {
      alphaChanged ||= delta !== 0;
      continue;
    }
    squares += delta * delta;
    maxDelta = Math.max(maxDelta, delta);
  }
  const mse = squares / ((a.length / 4) * 3);
  return { psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), maxDelta, alphaChanged };
}
