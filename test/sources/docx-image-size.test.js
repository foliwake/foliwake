// `drive to-docs` Word file: pictures are shown at most 320 × 260 px in the document (display size only; the
// bytes are unchanged), so a slide stays readable while editing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { docxImage } from '../../dist/sources/docs-migration/docx-writer.js';

const png = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).png().toBuffer();

test('a wide picture is scaled to the box width, keeping its proportions', async () => {
  const image = await docxImage(await png(1600, 900));
  assert.deepEqual([image.width, image.height], [320, 180]);
});

test('a tall picture is scaled to the box height', async () => {
  const image = await docxImage(await png(800, 1600));
  assert.deepEqual([image.width, image.height], [130, 260]);
});

test('a small picture keeps its size and its bytes', async () => {
  const bytes = await png(200, 100);
  const image = await docxImage(bytes);
  assert.deepEqual([image.width, image.height], [200, 100]);
  assert.equal(image.bytes, bytes);
});
