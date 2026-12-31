// The upload routes over SeaweedFS (file-layer slice 4c): an MP3 in parts through the store's multipart upload, the
// file present on the second check, wrong bytes and a broken GeoJSON refused and never visible, an indexed file in the
// bucket checked whole by ranges, and two sessions of one file that both complete leaving one object.
// Unreachable store → these tests FAIL; FOLIWAKE_SKIP_STORE=1 → skip.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, describe, test } from 'node:test';

import { uploadFile } from '../../dist/files/upload/client.js';
import { BodyBudget } from '../../dist/files/upload/body-budget.js';
import { completeUpload } from '../../dist/files/upload/complete.js';
import { declare } from '../../dist/files/upload/declared.js';
import { receivePart } from '../../dist/files/upload/parts.js';
import { createSession } from '../../dist/files/upload/sessions.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { FWIX_TYPE, INDEXED_DATA, indexedFile, withBrokenTail } from './indexed-helpers.js';
import { MiB, SETTINGS, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

const env = await s3Environment();

describe('upload routes over SeaweedFS', { skip: env.skip, timeout: 240_000 }, () => {
  let t;
  let bucket;
  let store;
  before(async () => {
    bucket = await createTestBucket(env);
    store = bucket.makeStore({ timeoutMs: 30_000 });
    t = await startUploadApi({ partBytes: 5 * MiB });
    t.use(store);
  });
  after(async () => {
    await t?.close();
    await bucket?.cleanup();
  });

  const media = async (file) => store.head(`media/${file.sha256}.${file.ext}`);

  test('an MP3 in parts: stored with its SHA-256, then present with 0 bytes sent', async () => {
    const file = await localFile(t.scratch, 's3.mp3', mp3Bytes(12 * MiB));
    assert.deepEqual(await uploadFile(t.client(), file), { status: 'present', sent: file.bytes });
    const stored = await store.get(`media/${file.sha256}.mp3`);
    assert.equal(sha256Of(stored.body), file.sha256);
    assert.equal(stored.contentType, 'audio/mpeg');
    assert.deepEqual(await uploadFile(t.client(), file), { status: 'present', sent: 0 });
  });

  test('parts that are each right but not the declared file are never visible', async () => {
    const bytes = mp3Bytes(7 * MiB);
    const declared = { sha256: sha256Of(Buffer.from('not these bytes')), bytes: bytes.length, ext: 'mp3' };
    const { href } = (await batch(t, [declared])).body.objects[0].upload;
    for (const [n, piece] of [
      [1, bytes.subarray(0, 5 * MiB)],
      [2, bytes.subarray(5 * MiB)],
    ]) {
      const sent = await request(t, `${href}/parts/${n}`, {
        method: 'PUT',
        headers: { 'x-part-sha256': sha256Of(piece) },
        body: piece,
      });
      assert.equal(sent.status, 200, await sent.text());
    }
    const complete = await request(t, `${href}/complete`, { method: 'POST' });
    assert.equal(complete.status, 422);
    assert.deepEqual(await media(declared), { status: 'missing' });
  });

  test('a GeoJSON with a broken tail is spooled and refused, never visible', async () => {
    const feature = JSON.stringify({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [44.8, 41.7] },
      properties: {},
    });
    const text = `{"type":"FeatureCollection","features":[${Array(80_000).fill(feature).join(',')},{"type":"Fe`;
    const file = await localFile(t.scratch, 'broken.geojson', Buffer.from(text));
    await assert.rejects(uploadFile(t.client(), file), { code: 'CONTENT_DATA_INVALID' });
    assert.deepEqual(await media(file), { status: 'missing' });
  });

  test('an indexed file found in the bucket without a receipt is checked whole, by ranges', async () => {
    t.use(store, INDEXED_DATA);
    try {
      const good = await indexedFile({ records: 900, payloadBytes: 10_000 });
      const files = [good, withBrokenTail(good)].map((bytes) => ({ bytes, sha256: sha256Of(bytes) }));
      for (const { sha256, bytes } of files) await store.putCreateOnly(`media/${sha256}.fwix`, bytes, FWIX_TYPE);
      const declared = files.map(({ sha256, bytes }) => ({ sha256, bytes: bytes.length, ext: 'fwix' }));
      const { objects } = (await batch(t, declared)).body;
      assert.deepEqual(
        objects.map(({ status, code }) => [status, code]),
        [
          ['present', undefined],
          ['refused', 'CONTENT_DATA_INVALID'],
        ],
      );
      assert.equal((await store.head(`file-facts/v1/${files[1].sha256}.json`)).status, 'missing');
    } finally {
      t.use(store);
    }
  });

  // A characterization of SeaweedFS, not the contract: the create-only contract of two completions at once is held
  // strictly on the memory store (upload-resume.test.js), which joins them one at a time.
  test('SeaweedFS: two sessions of one file that both complete leave the checked bytes', async () => {
    const bytes = mp3Bytes(6 * MiB);
    const file = await localFile(t.scratch, 'race.mp3', bytes);
    const declared = declare(SETTINGS, file).file;
    const context = (principal) => ({
      purpose: 'sources',
      site: { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch },
      settings: { partBytes: 5 * MiB, verifyExisting: false, now: Date.now },
      bodies: new BodyBudget(),
      principal,
    });
    const run = async (principal) => {
      const made = await createSession(store, {
        file: declared,
        mode: 'multipart',
        partBytes: 5 * MiB,
        principal,
        now: Date.now(),
      });
      for (const [n, piece] of [
        [1, bytes.subarray(0, 5 * MiB)],
        [2, bytes.subarray(5 * MiB)],
      ]) {
        await receivePart(
          context(principal),
          made.value.id,
          { n, bytes: piece.length, sha256: sha256Of(piece) },
          Readable.from([piece]),
        );
      }
      return completeUpload(context(principal), made.value.id);
    };
    const outcomes = await Promise.all([run('account:a'), run('account:b')]);
    // SeaweedFS 4.48 holds If-None-Match on a completion that comes after another (the probe) but not always on two
    // at the same moment: then both answer created, and the object is written twice with the same checked bytes.
    assert.ok(outcomes.some((each) => each.created));
    assert.ok(outcomes.every((each) => each.status === 'present'));
    assert.equal(sha256Of((await store.get(`media/${file.sha256}.mp3`)).body), file.sha256);
  });
});
