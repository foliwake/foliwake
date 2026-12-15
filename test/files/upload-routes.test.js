// The batch check and uploads of data files (file-layer §6, slice 4c) over HTTP, on a memory store with multipart
// writes: refusals before any byte, the single PUT, parts in order, completion, receipts, wrong bytes never visible.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { OWNER, keyFor } from '../http/helpers.js';
import { MiB, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

describe('upload routes', { timeout: 120_000 }, () => {
  let t;
  let store;
  before(async () => (t = await startUploadApi()));
  after(async () => t.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store);
  });

  test('refusals come before any byte, and nothing is written', async () => {
    const sha = 'a'.repeat(64);
    const { status, body } = await batch(t, [
      { sha256: sha, bytes: 10, ext: 'exe' },
      { sha256: sha, bytes: 201 * MiB, ext: 'mp3' },
      { sha256: 'nope', bytes: 10, ext: 'mp3' },
      { sha256: sha, bytes: 0, ext: 'mp3' },
    ]);
    assert.equal(status, 200);
    const codes = body.objects.map((object) => `${object.status} ${object.code}`);
    const expected = ['FILE_KIND_NOT_ALLOWED', 'CONTENT_DATA_TOO_LARGE', 'FILE_DECLARATION_INVALID'];
    assert.deepEqual(
      codes,
      [...expected, 'FILE_DECLARATION_INVALID'].map((code) => `refused ${code}`),
    );
    t.use(store, null);
    const off = await batch(t, [{ sha256: sha, bytes: 10, ext: 'mp3' }]);
    assert.equal(off.body.objects[0].code, 'FILES_NOT_ENABLED');
    assert.deepEqual(writesOf(store), []);
  });

  test('a small file: one PUT, then the second check is present and sends 0 bytes', async () => {
    const file = await localFile(t.scratch, 'small.mp3', mp3Bytes(200_000));
    const first = await uploadFile(t.client(), file);
    assert.deepEqual(first, { status: 'present', sent: file.bytes });
    assert.ok(store.keys().includes(`media/${file.sha256}.mp3`));
    assert.ok(store.keys().includes(`file-facts/v1/${file.sha256}.json`));
    const second = await uploadFile(t.client(), file);
    assert.deepEqual(second, { status: 'present', sent: 0 });
  });

  test('a small file with other bytes than declared is refused and never stored', async () => {
    const bytes = mp3Bytes(1000);
    const route = `${sha256Of(Buffer.from('other'))}.mp3`;
    const response = await request(t, route, { method: 'PUT', body: bytes });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error.code, 'UPLOAD_HASH_MISMATCH');
    assert.deepEqual(store.keys(), []);
  });

  test('a large MP3 goes in parts to the multipart upload: one object, a receipt, nothing left open', async () => {
    const file = await localFile(t.scratch, 'large.mp3', mp3Bytes(3.5 * MiB));
    const parts = [];
    const done = await uploadFile(t.client(t.ownerKey, { onPart: (n) => parts.push(n) }), file);
    assert.deepEqual(done, { status: 'present', sent: file.bytes });
    assert.deepEqual(parts, [1, 2, 3, 4]);
    assert.equal(store.openUploads(), 0);
    const object = await store.get(`media/${file.sha256}.mp3`);
    assert.equal(sha256Of(object.body), file.sha256);
    assert.equal(object.contentType, 'audio/mpeg');
    const receipt = JSON.parse((await store.get(`file-facts/v1/${file.sha256}.json`)).body);
    assert.deepEqual(receipt.checked, [{ format: 'mp3', checker: 1 }]);
    assert.equal(store.log.filter(([op]) => op === 'putPart').length, 4);
  });

  test('an author may upload; an unsigned request and an unknown key may not', async () => {
    const file = await localFile(t.scratch, 'author.mp3', mp3Bytes(1000));
    assert.equal((await uploadFile(t.client(t.authorKey), file)).status, 'present');
    const unsigned = await fetch(`${t.api.base}/api/sites/acme/files/batch`, { method: 'POST' });
    assert.equal(unsigned.status, 401);
    const unknown = await batch(t, [], 'fwk_not-a-key');
    assert.equal(unknown.status, 401);
    const other = await fetch(`${t.api.base}/api/sites/other/files/batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.ownerKey}` },
    });
    assert.equal(other.status, 404);
  });

  test("an author extension's key may not upload", async () => {
    const extensionKey = await keyFor(t.api, OWNER, 'foliwake-extension/0.2.0');
    const { status, body } = await batch(t, [{ sha256: 'a'.repeat(64), bytes: 10, ext: 'mp3' }], extensionKey);
    assert.equal(status, 403);
    assert.equal(body.error.code, 'KEY_FORBIDS');
  });

  test('a part with other bytes than its X-Part-Sha256 is refused and the session still expects it', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { body } = await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }]);
    const { href } = body.objects[0].upload;
    const part = bytes.subarray(0, MiB);
    const wrong = await request(t, `${href}/parts/1`, {
      method: 'PUT',
      headers: { 'x-part-sha256': sha256Of(Buffer.from('x')) },
      body: part,
    });
    assert.equal(wrong.status, 422);
    assert.equal((await wrong.json()).error.code, 'PART_REJECTED');
    const state = await (await request(t, href)).json();
    assert.equal(state.nextPart, 1);
    const later = await request(t, `${href}/parts/2`, {
      method: 'PUT',
      headers: { 'x-part-sha256': sha256Of(part) },
      body: part,
    });
    assert.equal(later.status, 409);
    assert.equal((await later.json()).error.nextPart, 1);
  });

  test('parts that are each right but not the declared file: refused at completion, never visible', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const declared = { sha256: sha256Of(Buffer.from('another file')), bytes: bytes.length, ext: 'mp3' };
    const { body } = await batch(t, [declared]);
    const { href } = body.objects[0].upload;
    for (let n = 1; n <= 3; n++) {
      const part = bytes.subarray((n - 1) * MiB, n * MiB);
      const sent = await request(t, `${href}/parts/${n}`, {
        method: 'PUT',
        headers: { 'x-part-sha256': sha256Of(part) },
        body: part,
      });
      assert.equal(sent.status, 200, await sent.text());
    }
    const complete = await request(t, `${href}/complete`, { method: 'POST' });
    assert.equal(complete.status, 422);
    assert.equal((await complete.json()).error.code, 'UPLOAD_HASH_MISMATCH');
    assert.ok(!store.keys().some((key) => key.startsWith('media/')));
    assert.equal(store.openUploads(), 0);
    assert.equal((await (await request(t, href)).json()).state, 'refused');
  });

  test('a file that is not an MP3 is refused at completion by its head check', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    bytes.write('XYZ', 0, 'latin1');
    const file = await localFile(t.scratch, 'fake.mp3', bytes);
    await assert.rejects(uploadFile(t.client(), file), { code: 'CONTENT_DATA_INVALID' });
    assert.ok(!store.keys().some((key) => key.startsWith('media/')));
  });

  test('a 40 MB GeoJSON with a valid head and a broken tail is spooled, refused and never visible', async () => {
    const feature = JSON.stringify({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [44.8, 41.7] },
      properties: {},
    });
    const count = Math.ceil((40 * MiB) / (feature.length + 1));
    const text = `{"type":"FeatureCollection","features":[${Array(count).fill(feature).join(',')},{"type":"Feat`;
    const file = await localFile(t.scratch, 'broken.geojson', Buffer.from(text));
    await assert.rejects(uploadFile(t.client(), file), { code: 'CONTENT_DATA_INVALID' });
    assert.deepEqual(
      writesOf(store).filter((write) => write.includes('media/')),
      [],
    );
    assert.equal(store.log.filter(([op]) => op === 'createMultipart').length, 0, 'whole formats never use multipart');
  });

  test('a client that goes away in the middle of a part leaves the session expecting that part', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { body } = await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }]);
    const { href } = body.objects[0].upload;
    const part = bytes.subarray(0, MiB);
    await new Promise((resolve) => {
      const headers = { authorization: `Bearer ${t.ownerKey}`, 'x-part-sha256': sha256Of(part), 'content-length': MiB };
      const sending = http.request(`${href}/parts/1`, { method: 'PUT', headers });
      sending.on('error', resolve);
      sending.write(part.subarray(0, MiB / 2), () => setTimeout(() => sending.destroy(), 100));
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const state = await (await request(t, href)).json();
    assert.equal(state.nextPart, 1);
    const again = await request(t, `${href}/parts/1`, {
      method: 'PUT',
      headers: { 'x-part-sha256': sha256Of(part) },
      body: part,
    });
    assert.equal(again.status, 200, await again.text());
  });

  test('wrong routes and methods', async () => {
    assert.equal((await request(t, 'batch')).status, 405);
    assert.equal((await request(t, 'nothing-here')).status, 404);
    assert.equal((await request(t, 'uploads/up_123')).status, 404);
    const download = await (
      await fetch(`${t.api.base}/api/sites/acme/files/batch`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.ownerKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'download', objects: [] }),
      })
    ).json();
    assert.equal(download.error.code, 'BATCH_INVALID');
  });
});
