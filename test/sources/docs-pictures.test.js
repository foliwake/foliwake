// `drive to-docs` compares pictures by their pixels (Google's DOCX import re-encodes them):
// a lossless re-encode is the same picture, another size, lost transparency or a visible change is not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { comparePictures } from '../../dist/sources/docs-migration/pictures.js';

/** A small picture with some detail (a gradient), RGBA. */
async function picture() {
  const width = 64;
  const height = 48;
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) data.set([(i * 7) % 256, (i * 3) % 256, 120, 255], i * 4);
  return sharp(data, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
}

test('a lossless re-encode (other bytes, metadata, no alpha channel) is the same picture: pixels identical', async () => {
  const original = await picture();
  const reencoded = await sharp(original).removeAlpha().png({ compressionLevel: 1 }).withMetadata({ density: 300 }).toBuffer();
  assert.notDeepEqual(Buffer.from(reencoded), Buffer.from(original));
  assert.deepEqual(await comparePictures(original, reencoded), { same: true, detail: 'pixels identical' });
});

test('a near-lossless step (high-quality WebP) is the same picture; a low-quality JPEG is not', async () => {
  const original = await picture();
  const fine = await comparePictures(original, await sharp(original).webp({ lossless: false, nearLossless: true, quality: 100 }).toBuffer());
  assert.equal(fine.same, true, fine.detail);
  const rough = await comparePictures(original, await sharp(original).jpeg({ quality: 20 }).toBuffer());
  assert.equal(rough.same, false);
  assert.match(rough.detail, /a different picture \(PSNR/);
});

test('a visible change, another size, lost transparency: different', async () => {
  const original = await picture();
  const changed = await comparePictures(original, await sharp(original).modulate({ brightness: 1.3 }).png().toBuffer());
  assert.equal(changed.same, false);
  const resized = await comparePictures(original, await sharp(original).resize(32, 24).png().toBuffer());
  assert.match(resized.detail, /a different size: 64×48 in Markdown, 32×24 in the document/);
  const holey = await sharp(original).composite([{ input: Buffer.from([0, 0, 0, 0]), raw: { width: 1, height: 1, channels: 4 }, tile: true, blend: 'dest-in' }]).png().toBuffer();
  const flattened = await sharp(holey).flatten({ background: '#ffffff' }).png().toBuffer();
  const alpha = await comparePictures(holey, flattened);
  assert.equal(alpha.same, false);
  assert.match(alpha.detail, /transparency changed/);
});
