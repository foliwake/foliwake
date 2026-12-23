// The container walk of an original (src/files/image-animation.ts): every form of animation is found, still images of
// each format are still, and one rule holds for every format: a container that does not end exactly at its structural
// end, cut at any byte or with a malformed size field, is damaged, animated or not.
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { test } from 'node:test';

import { framesOf } from '../../dist/files/image-animation.js';
import { animatedForms, solid } from './originals-helpers.js';

const WALKED = ['png', 'webp', 'gif', 'avif'];

async function stills() {
  const entries = await Promise.all(WALKED.map(async (ext) => [ext, await solid(16, 9)[ext]().toBuffer()]));
  return Object.fromEntries(entries);
}

test('each animated form is animated by its container', async () => {
  for (const [name, [bytes, ext]] of Object.entries(await animatedForms())) {
    assert.equal(framesOf(`.${ext}`, bytes), 'animated', name);
  }
});

test('a still image of each format is still; a JPEG is left to the decoder', async () => {
  for (const [ext, bytes] of Object.entries(await stills())) assert.equal(framesOf(`.${ext}`, bytes), 'still', ext);
  assert.equal(framesOf('.jpg', await solid(16, 9).jpeg().toBuffer()), 'still');
});

test('every format, still or animated, cut at any byte length is damaged', async () => {
  const forms = { ...(await animatedForms()) };
  for (const [ext, bytes] of Object.entries(await stills())) forms[`still ${ext}`] = [bytes, ext];
  for (const [name, [bytes, ext]] of Object.entries(forms)) {
    for (let length = 0; length < bytes.length; length++) {
      assert.equal(framesOf(`.${ext}`, bytes.subarray(0, length)), 'damaged', `${name} cut to ${length}`);
    }
  }
});

test('bytes after the structural end are damaged too', async () => {
  for (const [ext, bytes] of Object.entries(await stills())) {
    assert.equal(framesOf(`.${ext}`, Buffer.concat([bytes, Buffer.from([0, 0, 0])])), 'damaged', ext);
  }
});

/** The offset of the first PNG chunk of a type. */
function pngChunk(png, type) {
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at))
    if (png.toString('latin1', at + 4, at + 8) === type) return at;
  throw new Error(`no ${type}`);
}

test('PNG: a wrong CRC, a length past the end, a first chunk that is not IHDR', async () => {
  const png = (await stills()).png;
  const badCrc = Buffer.from(png);
  badCrc[pngChunk(png, 'IDAT') + 8] ^= 0xff;
  const longChunk = Buffer.from(png);
  longChunk.writeUInt32BE(0x7ffffff0, pngChunk(png, 'IDAT'));
  const noHeader = Buffer.from(png);
  noHeader.write('IHDX', 12, 'latin1');
  const crc = crc32(noHeader.subarray(12, 12 + 4 + 13));
  noHeader.writeUInt32BE(crc, 8 + 8 + 13);
  for (const [name, bytes] of Object.entries({ badCrc, longChunk, noHeader })) {
    assert.equal(framesOf('.png', bytes), 'damaged', name);
  }
});

test('WebP: a RIFF size that is not the file, a chunk longer than the file', async () => {
  const webp = (await stills()).webp;
  const riffSize = Buffer.from(webp);
  riffSize.writeUInt32LE(webp.length, 4);
  const chunkSize = Buffer.from(webp);
  chunkSize.writeUInt32LE(webp.length, 16);
  assert.equal(framesOf('.webp', riffSize), 'damaged', 'RIFF size');
  assert.equal(framesOf('.webp', chunkSize), 'damaged', 'chunk size');
});

/** A top-level box: its 32-bit size field, its type, and `rest` after them. */
function box(size, type, rest = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, rest]);
}

test('AVIF: a size under 8, a 64-bit size under 16 or past the end, a partial box, no ftyp first', async () => {
  const avif = (await stills()).avif;
  const large = (value) => {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(value);
    return size;
  };
  const cases = {
    'a size under 8': Buffer.concat([avif, box(4, 'free')]),
    'a 64-bit size under 16': Buffer.concat([avif, box(1, 'free', large(12n))]),
    'a 64-bit size past the end': Buffer.concat([avif, box(1, 'free', large(1000n))]),
    'a partial box header': Buffer.concat([avif, Buffer.from([0, 0, 0, 16, 0x66])]),
    'a box longer than the file': Buffer.concat([avif, box(64, 'free')]),
    'no ftyp first': Buffer.concat([box(8, 'free'), avif]),
  };
  for (const [name, bytes] of Object.entries(cases)) assert.equal(framesOf('.avif', bytes), 'damaged', name);
  const sized = Buffer.concat([avif, box(1, 'free', large(24n)), Buffer.alloc(8)]);
  assert.equal(framesOf('.avif', sized), 'still', 'a valid 64-bit size is read');
});

test('GIF: data after the trailer, a GIF with no image', async () => {
  const gif = (await stills()).gif;
  assert.equal(framesOf('.gif', Buffer.concat([gif, Buffer.from([0x3b])])), 'damaged');
  const header = gif.subarray(0, 13 + (gif[10] & 0x80 ? 3 * 2 ** ((gif[10] & 7) + 1) : 0));
  assert.equal(framesOf('.gif', Buffer.concat([header, Buffer.from([0x3b])])), 'damaged');
});
