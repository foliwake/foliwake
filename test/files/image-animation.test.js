// The container walk of an original (src/files/image-animation.ts): every form of animation is found, still images of
// each format are still, and one rule holds for every format: a container that does not end exactly at its structural
// end, cut at any byte or with a malformed size field, is damaged, animated or not.
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { test } from 'node:test';

import { bytesReader } from '../../dist/files/byte-reader.js';
import { framesOf } from '../../dist/files/image-animation.js';
import { signatureCheck } from '../../dist/files/image-signature.js';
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

/** A PNG chunk of a type and data, with its length and CRC. */
function pngChunkOf(type, data) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typed.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typed), 8 + data.length);
  return chunk;
}

test('PNG: an IEND that holds data is damaged', async () => {
  const png = (await stills()).png;
  const iend = pngChunk(png, 'IEND');
  const withData = Buffer.concat([png.subarray(0, iend), pngChunkOf('IEND', Buffer.from('data'))]);
  assert.equal(framesOf('.png', withData), 'damaged');
  assert.equal(framesOf('.png', Buffer.concat([png.subarray(0, iend), pngChunkOf('IEND', Buffer.alloc(0))])), 'still');
});

/** A WebP with `chunks` after its own, the RIFF size kept right. */
function webpWith(webp, ...chunks) {
  const bytes = Buffer.concat([webp, ...chunks]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

function webpChunkOf(type, data) {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
}

test('WebP: a VP8X empty, of another size, not first, twice or with reserved bits set is damaged', async () => {
  const still = (await stills()).webp;
  const [animatedWebp] = (await animatedForms())['animated WebP'];
  assert.equal(animatedWebp.toString('latin1', 12, 16), 'VP8X', 'the fixture starts with VP8X');
  const flagged = (offset, value) => {
    const bytes = Buffer.from(animatedWebp);
    bytes[20 + offset] |= value;
    return bytes;
  };
  const cases = {
    'an empty VP8X after the image': webpWith(still, webpChunkOf('VP8X', Buffer.alloc(0))),
    'a ten-byte VP8X that is not first': webpWith(still, webpChunkOf('VP8X', Buffer.alloc(10))),
    'a VP8X twice': webpWith(animatedWebp, webpChunkOf('VP8X', animatedWebp.subarray(20, 30))),
    'a reserved high bit': flagged(0, 0x80),
    'the reserved low bit': flagged(0, 0x01),
    'a reserved byte': flagged(2, 0x01),
  };
  for (const [name, bytes] of Object.entries(cases)) assert.equal(framesOf('.webp', bytes), 'damaged', name);
  const twelve = Buffer.concat([still.subarray(0, 12), webpChunkOf('VP8X', Buffer.alloc(12)), still.subarray(12)]);
  twelve.writeUInt32LE(twelve.length - 8, 4);
  assert.equal(framesOf('.webp', twelve), 'damaged', 'a first VP8X of twelve bytes');
});

/** The still AVIF with its `ftyp` given a 64-bit size, and `minor` as its minor version when given. */
function withExtendedFtyp(avif, minor) {
  const size = avif.readUInt32BE(0);
  const payload = Buffer.from(avif.subarray(8, size));
  if (minor) payload.write(minor, 4, 'latin1');
  const head = Buffer.alloc(16);
  head.writeUInt32BE(1, 0);
  head.write('ftyp', 4, 'latin1');
  head.writeBigUInt64BE(BigInt(16 + payload.length), 8);
  return Buffer.concat([head, payload, avif.subarray(size)]);
}

/** The still AVIF with `extra` bytes of a brand list that is not whole 4-byte brands. */
function withPartialBrand(avif, major) {
  const size = avif.readUInt32BE(0);
  const ftyp = Buffer.concat([avif.subarray(0, size), Buffer.from('av')]);
  ftyp.writeUInt32BE(ftyp.length, 0);
  if (major) ftyp.write(major, 8, 'latin1');
  return Buffer.concat([ftyp, avif.subarray(size)]);
}

const signatureOf = (ext, bytes) => signatureCheck(ext)(bytesReader(bytes.subarray(0, 64), bytes.length), 'f').ok;

test('AVIF: an ftyp with a 64-bit size is read at its own offsets, by the walk and the signature alike', async () => {
  const avif = (await stills()).avif;
  const extended = withExtendedFtyp(avif);
  assert.equal(framesOf('.avif', extended), 'still');
  assert.equal(signatureOf('.avif', extended), true);
  const minorLikeSequence = withExtendedFtyp(avif, 'avis');
  assert.equal(framesOf('.avif', minorLikeSequence), 'still', 'the minor version is no brand');
  const ordinaryMinor = Buffer.from(avif);
  ordinaryMinor.write('avis', 12, 'latin1');
  assert.equal(framesOf('.avif', ordinaryMinor), 'still', 'nor in an ordinary ftyp');
});

test('AVIF: a brand list of partial brands is damaged, also with a sequence brand; the signature refuses it', async () => {
  const avif = (await stills()).avif;
  for (const major of [undefined, 'avis']) {
    const partial = withPartialBrand(avif, major);
    assert.equal(framesOf('.avif', partial), 'damaged', `major ${major ?? 'avif'}`);
    assert.equal(signatureOf('.avif', partial), false, `major ${major ?? 'avif'}`);
  }
});

test('AVIF: exactly one ftyp, first: a later ftyp is damaged, with a sequence brand or as a plain duplicate', async () => {
  const avif = (await stills()).avif;
  const ftyp = avif.subarray(0, avif.readUInt32BE(0));
  const sequenceFtyp = Buffer.from(ftyp);
  sequenceFtyp.write('avis', 8, 'latin1');
  for (const [name, later] of Object.entries({ 'with avis': sequenceFtyp, 'a plain duplicate': ftyp })) {
    const bytes = Buffer.concat([ftyp, later, avif.subarray(ftyp.length)]);
    assert.equal(framesOf('.avif', bytes), 'damaged', name);
    assert.equal(framesOf('.avif', Buffer.concat([avif, later])), 'damaged', `${name} at the end`);
  }
});
