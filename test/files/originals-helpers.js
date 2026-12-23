// Fixtures of the image original tests (originals-*.test.js): images made by sharp, a whole PUT of an original and
// the receipt the store holds of it.
import sharp from 'sharp';

import { request, sha256Of } from './upload-helpers.js';

export const solid = (width, height, background = '#3a6ea5') =>
  sharp({ create: { width, height, channels: 3, background } });

export const noisy = (width, height) =>
  sharp({ create: { width, height, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 30 } } });

/** Raw frames of `width` × `height`, one per colour, stacked as the pages of one image. */
async function stackedFrames(width, height, colours) {
  const frames = await Promise.all(colours.map((colour) => solid(width, height, colour).raw().toBuffer()));
  const raw = { width, height: height * colours.length, channels: 3, pageHeight: height };
  return sharp(Buffer.concat(frames), { raw });
}

/** An animated GIF or WebP: one frame per colour. */
export async function animated(format, width, height, colours = ['#ff0000', '#0000ff']) {
  const image = await stackedFrames(width, height, colours);
  return format === 'gif' ? image.gif({ loop: 0 }).toBuffer() : image.webp({ loop: 0 }).toBuffer();
}

/** A PUT of `bytes` as `<sha256>.<ext>`; the answer's status, headers and JSON. */
export async function put(t, bytes, ext, { sha256 = sha256Of(bytes), token } = {}) {
  const response = await request(t, `${sha256}.${ext}`, { method: 'PUT', body: bytes, ...(token ? { token } : {}) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

export async function receiptOf(store, sha256) {
  const found = await store.get(`file-facts/v1/${sha256}.json`);
  return found.status === 'ok' ? JSON.parse(found.body.toString('utf8')) : null;
}

/** The image facts of the receipt entry of a format. */
export async function factsOf(store, bytes, format) {
  const receipt = await receiptOf(store, sha256Of(bytes));
  return receipt?.checked.find((entry) => entry.format === format)?.facts?.image ?? null;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG with an animation control chunk (`acTL`) after its header: an APNG, of which decoders read one frame. */
export function withAnimationChunk(png) {
  const data = Buffer.alloc(8);
  data.writeUInt32BE(2, 0); // frames
  const typeAndData = Buffer.concat([Buffer.from('acTL', 'latin1'), data]);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 8 + data.length);
  const afterHeader = 8 + 25; // the signature, then IHDR (13 bytes of data)
  return Buffer.concat([png.subarray(0, afterHeader), chunk, png.subarray(afterHeader)]);
}
