// Image originals over the files API (src/files/upload/originals.ts): one whole PUT, a real check (the type's
// signature, then the whole image decoded on a check thread within the pixel budget), stored at
// `private/<sha256>.<ext>` and never at `media/`, with the image's facts in its receipt. Refused formats store nothing. The batch check and
// downloads by hash never name an original (docs/contracts/media-catalog.md §8).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';
import sharp from 'sharp';

import { MiB, batch, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

const solid = (width, height) => sharp({ create: { width, height, channels: 3, background: '#3a6ea5' } });
const noisy = (width, height) =>
  sharp({ create: { width, height, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 30 } } });

/** A PUT of `bytes` as `<sha256>.<ext>`; the answer's status and JSON. */
async function put(t, bytes, ext, { sha256 = sha256Of(bytes), token } = {}) {
  const response = await request(t, `${sha256}.${ext}`, { method: 'PUT', body: bytes, ...(token ? { token } : {}) });
  return { status: response.status, body: await response.json() };
}

async function receiptOf(store, sha256) {
  const found = await store.get(`file-facts/v1/${sha256}.json`);
  return found.status === 'ok' ? JSON.parse(found.body.toString('utf8')) : null;
}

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
    assert.deepEqual(await put(t, png, 'png'), { status: 200, body: { status: 'present', created: true } });
    assert.ok(store.keys().includes(`private/${sha}.png`));
    assert.ok(!store.keys().some((key) => key.startsWith('media/')), 'nothing at a deliverable key');
    const receipt = await receiptOf(store, sha);
    assert.deepEqual(receipt.checked, [
      { format: 'png', checker: 1, facts: { image: { width: 300, height: 200, frames: 1 } } },
    ]);
    assert.deepEqual(await put(t, png, 'png'), { status: 200, body: { status: 'present', created: false } });
  });

  test('every image type: JPEG (also as .jpeg), WebP, GIF frames, AVIF; facts as the image is shown', async () => {
    const turned = await solid(40, 30).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    assert.equal((await put(t, turned, 'jpeg')).status, 200);
    assert.ok(store.keys().includes(`private/${sha256Of(turned)}.jpg`), '.jpeg is stored under .jpg');
    const facts = async (bytes) => (await receiptOf(store, sha256Of(bytes))).checked[0].facts.image;
    assert.deepEqual(await facts(turned), { width: 30, height: 40, frames: 1 }, 'EXIF orientation 6 turns it');
    const webp = await solid(16, 9).webp().toBuffer();
    const avif = await solid(16, 9).avif().toBuffer();
    const frame = (background) => sharp({ create: { width: 10, height: 8, channels: 3, background } });
    const frames = [frame('#ff0000'), frame('#0000ff')].map((each) => each.raw().toBuffer());
    const raw = Buffer.concat(await Promise.all(frames));
    const gif = await sharp(raw, { raw: { width: 10, height: 16, channels: 3, pageHeight: 8 } })
      .gif({ loop: 0 })
      .toBuffer();
    for (const [bytes, ext] of [
      [webp, 'webp'],
      [avif, 'avif'],
      [gif, 'gif'],
    ]) {
      assert.equal((await put(t, bytes, ext)).status, 200, ext);
    }
    assert.deepEqual(await facts(webp), { width: 16, height: 9, frames: 1 });
    assert.deepEqual(await facts(avif), { width: 16, height: 9, frames: 1 });
    assert.deepEqual(await facts(gif), { width: 10, height: 8, frames: 2 });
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

  test('an AVIF must hold AV1: HEIF of another codec renamed .avif is refused', async () => {
    const avif = await solid(16, 9).avif().toBuffer();
    const notAvif = Buffer.from(avif);
    notAvif.write('heic', 8, 'latin1'); // the major brand
    notAvif.write('heic', avif.indexOf('avif', 16), 'latin1'); // and the compatible one
    const { status, body } = await put(t, notAvif, 'avif');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_INVALID');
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

  test("over the site's image limit, refused and nothing stored", async () => {
    const png = await noisy(64, 64).png().toBuffer();
    t.use(store, { allow: [], maxReleaseBytes: MiB, limits: { image: { maxBytes: 1000 } } });
    const { status, body } = await put(t, png, 'png');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_TOO_LARGE');
    assert.deepEqual(writesOf(store), []);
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

  test('a download by hash never sends an original, and does not ask the store', async () => {
    const png = await solid(8, 8).png().toBuffer();
    assert.equal((await put(t, png, 'png')).status, 200);
    const before = store.log.length;
    for (const ext of ['png', 'PNG']) {
      const response = await request(t, `${sha256Of(png)}.${ext.toLowerCase()}`);
      assert.equal(response.status, 422);
      assert.equal((await response.json()).error.code, 'FILE_ORIGINAL_NOT_BY_HASH');
    }
    assert.equal(store.log.length, before, 'the store was not read');
  });

  test('an author may upload an original; a key without files.write may not', async () => {
    const png = await solid(9, 9).png().toBuffer();
    assert.equal((await put(t, png, 'png', { token: t.authorKey })).status, 200);
    const { status } = await put(t, await solid(10, 10).png().toBuffer(), 'png', { token: 'fwk_not_a_key' });
    assert.equal(status, 401);
  });
});
