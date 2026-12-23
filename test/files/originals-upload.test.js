// Image originals over the files API (src/files/upload/originals.ts): one whole PUT, a real check (the type's
// signature, then every frame of the image decoded on a check thread within the pixel budget), stored at
// `private/<sha256>.<ext>` and never at `media/`, with the image's facts in its receipt. Refused formats store
// nothing. The batch check and downloads by hash never name an original (docs/contracts/media-catalog.md §8).
// Limits, the budget of bodies, rights and create-only writes: originals-limits.test.js.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { decoderFindsType } from '../../dist/files/image-decode.js';
import { animated, factsOf, noisy, put, receiptOf, solid, withAnimationChunk } from './originals-helpers.js';
import { batch, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

describe('image originals over the files API', { timeout: 120_000 }, () => {
  let t;
  let store;
  before(async () => (t = await startUploadApi({ partBytes: 64 * 1024 })));
  after(async () => t.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store);
  });

  test('a PNG is stored at its private key with its facts; a second PUT finds it', async () => {
    const png = await noisy(300, 200).png().toBuffer();
    assert.ok(png.length > 64 * 1024, 'larger than one part: an original is still sent whole');
    const sha = sha256Of(png);
    assert.deepEqual((await put(t, png, 'png')).body, { status: 'present', created: true });
    assert.ok(store.keys().includes(`private/${sha}.png`));
    assert.ok(!store.keys().some((key) => key.startsWith('media/')), 'nothing at a deliverable key');
    const receipt = await receiptOf(store, sha);
    const facts = { image: { width: 300, height: 200, frames: 1 } };
    assert.deepEqual(receipt.checked, [{ format: 'png', checker: 1, facts }]);
    assert.deepEqual((await put(t, png, 'png')).body, { status: 'present', created: false });
  });

  test('every image type: JPEG (also as .jpeg), WebP, GIF frames, AVIF; facts as the image is shown', async () => {
    const turned = await solid(40, 30).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    assert.equal((await put(t, turned, 'jpeg')).status, 200);
    assert.ok(store.keys().includes(`private/${sha256Of(turned)}.jpg`), '.jpeg is stored under .jpg');
    assert.deepEqual(await factsOf(store, turned, 'jpg'), { width: 30, height: 40, frames: 1 }, 'orientation 6');
    const webp = await solid(16, 9).webp().toBuffer();
    const avif = await solid(16, 9).avif().toBuffer();
    const gif = await animated('gif', 10, 8);
    for (const [bytes, ext] of [
      [webp, 'webp'],
      [avif, 'avif'],
      [gif, 'gif'],
    ]) {
      assert.equal((await put(t, bytes, ext)).status, 200, ext);
    }
    assert.deepEqual(await factsOf(store, webp, 'webp'), { width: 16, height: 9, frames: 1 });
    assert.deepEqual(await factsOf(store, avif, 'avif'), { width: 16, height: 9, frames: 1 });
    assert.deepEqual(await factsOf(store, gif, 'gif'), { width: 10, height: 8, frames: 2 });
  });

  test('an animated WebP: every frame counted in its facts', async () => {
    const webp = await animated('webp', 12, 10, ['#ff0000', '#00ff00', '#0000ff']);
    assert.equal((await put(t, webp, 'webp')).status, 200);
    assert.deepEqual(await factsOf(store, webp, 'webp'), { width: 12, height: 10, frames: 3 });
  });

  test('the pixel budget counts every frame: an animation over it is refused, each frame under it', async () => {
    const webp = await animated('webp', 5000, 4200); // 21 MP a frame, 42 MP in all
    const { status, body } = await put(t, webp, 'webp');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(body.error.message, /42\.0 MP; the limit is 40\.0 MP/);
    assert.deepEqual(writesOf(store), []);
  });

  test('a damaged later frame of an animation refuses the image', async () => {
    const webp = await animated('webp', 12, 10);
    const second = webp.indexOf('ANMF', webp.indexOf('ANMF') + 4);
    const damaged = Buffer.from(webp);
    damaged.fill(0, second + 8 + 16 + 8, second + 8 + 16 + 30); // the second frame's image data
    const { status, body } = await put(t, damaged, 'webp');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_INVALID');
    assert.deepEqual(writesOf(store), []);
  });

  test('an animated PNG is refused: its frames after the first cannot be checked', async () => {
    const apng = withAnimationChunk(await solid(8, 8).png().toBuffer());
    const { status, body } = await put(t, apng, 'png');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_INVALID');
    assert.match(body.error.message, /animated PNG/);
    assert.deepEqual(writesOf(store), []);
  });

  test('refused formats: another type, a damaged image, no image, too many pixels; nothing is stored', async () => {
    const png = await noisy(120, 120).png().toBuffer();
    const cases = [
      [png, 'jpg', 'CONTENT_DATA_INVALID', /not a JPEG image/],
      [png.subarray(0, png.length - 400), 'png', 'CONTENT_DATA_INVALID', /cannot be decoded whole/],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'png', 'CONTENT_DATA_INVALID', /not a PNG/],
      [await solid(7000, 6000).png().toBuffer(), 'png', 'CONTENT_DATA_TOO_LARGE', /42\.0 MP; the limit is 40\.0 MP/],
    ];
    for (const [bytes, ext, code, message] of cases) {
      const { status, body } = await put(t, bytes, ext);
      assert.equal(status, 422, `${ext} ${code}`);
      assert.equal(body.error.code, code);
      assert.match(body.error.message, message);
    }
    assert.deepEqual(writesOf(store), []);
  });

  test('an AVIF must hold AV1: the decoder check refuses HEIF of another codec', () => {
    assert.equal(decoderFindsType('.avif', { format: 'heif', compression: 'av1' }), true);
    assert.equal(decoderFindsType('.avif', { format: 'heif', compression: 'hevc' }), false);
    assert.equal(decoderFindsType('.avif', { format: 'heif' }), false, 'no codec reported');
    assert.equal(decoderFindsType('.png', { format: 'jpeg' }), false);
  });

  test('a HEIF file named .avif fails the signature check before it is decoded', async () => {
    const avif = await solid(16, 9).avif().toBuffer();
    const heic = Buffer.from(avif);
    heic.write('heic', 8, 'latin1'); // the major brand
    heic.write('heic', avif.indexOf('avif', 16), 'latin1'); // and the compatible one
    const { status, body } = await put(t, heic, 'avif');
    assert.equal(status, 422);
    assert.match(body.error.message, /not an AVIF image: its bytes are of another type/);
    assert.deepEqual(writesOf(store), []);
  });

  test('kinds that are no image are refused by extension, before any byte', async () => {
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    for (const ext of ['svg', 'heic', 'bmp', 'tiff']) {
      const { status, body } = await put(t, bytes, ext);
      assert.equal(status, 422, ext);
      assert.equal(body.error.code, 'FILE_KIND_NOT_ALLOWED', ext);
    }
    assert.deepEqual(writesOf(store), []);
  });

  test('facts that are missing, malformed or wrong in a receipt are written again by the next upload', async () => {
    const png = await solid(30, 20).png().toBuffer();
    const sha = sha256Of(png);
    const right = { image: { width: 30, height: 20, frames: 1 } };
    const stale = [undefined, { image: { width: 'x' } }, { image: { width: 1, height: 1, frames: 1 } }];
    for (const facts of stale) {
      const each = createMemoryStore();
      t.use(each);
      const entry = { format: 'png', checker: 1, ...(facts === undefined ? {} : { facts }) };
      const receipt = { version: 1, sha256: sha, bytes: png.length, checked: [entry] };
      await each.putCreateOnly(`file-facts/v1/${sha}.json`, Buffer.from(JSON.stringify(receipt)), 'application/json');
      assert.equal((await put(t, png, 'png')).status, 200, JSON.stringify(facts));
      assert.deepEqual((await receiptOf(each, sha)).checked, [{ format: 'png', checker: 1, facts: right }]);
    }
  });

  test('a site without the files setting takes originals: they are no data files', async () => {
    t.use(store, null);
    const png = await solid(8, 8).png().toBuffer();
    assert.equal((await put(t, png, 'png')).status, 200);
    assert.ok(store.keys().includes(`private/${sha256Of(png)}.png`));
  });

  test('the batch check never answers for an original, also one that is stored', async () => {
    const png = await solid(8, 8).png().toBuffer();
    assert.equal((await put(t, png, 'png')).status, 200);
    const declared = { sha256: sha256Of(png), bytes: png.length, ext: 'png' };
    for (const operation of ['upload', 'check']) {
      const { status, body } = await batch(t, [declared], t.ownerKey, operation);
      assert.equal(status, 200);
      assert.equal(body.objects[0].status, 'refused', operation);
      assert.equal(body.objects[0].code, 'FILE_ORIGINAL_WHOLE_ONLY', operation);
    }
  });

  test('a download by hash never sends an original, by any of its extensions, and does not ask the store', async () => {
    const jpg = await solid(8, 8).jpeg().toBuffer();
    assert.equal((await put(t, jpg, 'jpg')).status, 200);
    const before = store.log.length;
    for (const ext of ['jpg', 'jpeg']) {
      const response = await request(t, `${sha256Of(jpg)}.${ext}`);
      assert.equal(response.status, 422, ext);
      assert.equal((await response.json()).error.code, 'FILE_ORIGINAL_NOT_BY_HASH', ext);
    }
    assert.equal(store.log.length, before, 'the store was not read');
  });
});
