// Multipart writes (types.ts MultipartStore; file-layer §6.2, slice 4c), shared by every store that has them: nothing
// visible before completion, parts held to their size and SHA-256, completion joins exactly the named parts in order
// and only when the key is absent, abort drops the upload. `ctx()` returns { store } once the suite's `before` ran.
// Parts are 5 MiB (S3's minimum for every part but the last). Each case is a named function of the store.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { streamOf } from './stream-put-conformance.js';

const MiB = 1024 * 1024;
const PART = 5 * MiB;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const declared = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });

async function putPart(store, key, uploadId, n, bytes, options = declared(bytes)) {
  return store.putPart(key, uploadId, n, streamOf(bytes).stream, options);
}

/** A key that is new to this run. */
const freshKey = (label) => `media/${randomBytes(8).toString('hex')}-${label}.mp3`;

async function joinsNamedPartsInOrder(store) {
  const key = freshKey('m1');
  const whole = randomBytes(PART + 1234);
  const { uploadId } = await store.createMultipart(key, { contentType: 'audio/mpeg' });
  const second = await putPart(store, key, uploadId, 2, whole.subarray(PART));
  const first = await putPart(store, key, uploadId, 1, whole.subarray(0, PART));
  assert.deepEqual(await store.get(key), { status: 'missing' });
  const parts = [
    { partNumber: 1, token: first.token },
    { partNumber: 2, token: second.token },
  ];
  assert.equal((await store.completeMultipartCreateOnly(key, uploadId, parts)).status, 'created');
  assert.equal(sha256((await store.get(key)).body), sha256(whole));
}

async function refusesPartsOfOtherBytes(store) {
  const key = freshKey('m2');
  const bytes = randomBytes(1000);
  const { uploadId } = await store.createMultipart(key);
  await assert.rejects(putPart(store, key, uploadId, 1, bytes, { bytes: 1000, sha256: sha256(Buffer.from('x')) }));
  await assert.rejects(putPart(store, key, uploadId, 1, bytes, { bytes: 999, sha256: sha256(bytes) }));
  const good = await putPart(store, key, uploadId, 1, bytes);
  const done = await store.completeMultipartCreateOnly(key, uploadId, [{ partNumber: 1, token: good.token }]);
  assert.equal(done.status, 'created');
  assert.equal(sha256((await store.get(key)).body), sha256(bytes));
}

async function joinsOnlyWhatTheTokenNames(store, refusesReplacedToken) {
  const key = freshKey('m3');
  const { uploadId } = await store.createMultipart(key);
  const older = randomBytes(2000);
  const named = [{ partNumber: 1, token: (await putPart(store, key, uploadId, 1, older)).token }];
  await putPart(store, key, uploadId, 1, randomBytes(2000));
  if (refusesReplacedToken) {
    await assert.rejects(store.completeMultipartCreateOnly(key, uploadId, named));
    assert.deepEqual(await store.get(key), { status: 'missing' });
    return store.abortMultipart(key, uploadId);
  }
  // SeaweedFS 4.48 keeps both and joins the one the token names. The upload route never writes a part twice.
  assert.equal((await store.completeMultipartCreateOnly(key, uploadId, named)).status, 'created');
  assert.equal(sha256((await store.get(key)).body), sha256(older));
}

async function keepsAnExistingKey(store) {
  const key = freshKey('m4');
  const original = randomBytes(300);
  assert.equal((await store.putCreateOnly(key, original)).status, 'created');
  const { uploadId } = await store.createMultipart(key);
  const part = await putPart(store, key, uploadId, 1, randomBytes(300));
  const done = await store.completeMultipartCreateOnly(key, uploadId, [{ partNumber: 1, token: part.token }]);
  assert.deepEqual(done, { status: 'exists' });
  assert.equal(sha256((await store.get(key)).body), sha256(original));
  await store.abortMultipart(key, uploadId);
  assert.equal(await store.multipartCreateOnly(), true);
}

async function abortDropsTheUpload(store) {
  const key = freshKey('m5');
  const { uploadId } = await store.createMultipart(key);
  const part = await putPart(store, key, uploadId, 1, randomBytes(100));
  await store.abortMultipart(key, uploadId);
  await store.abortMultipart(key, uploadId);
  const gone = { name: 'MultipartUploadGone' };
  await assert.rejects(store.completeMultipartCreateOnly(key, uploadId, [{ partNumber: 1, token: part.token }]), gone);
  await assert.rejects(putPart(store, key, uploadId, 2, randomBytes(100)), gone);
  assert.deepEqual(await store.get(key), { status: 'missing' });
}

export function defineMultipartConformance(ctx, { label = '', refusesReplacedToken = true } = {}) {
  const options = { timeout: 120_000 };
  const run = (name, check) => test(`${label}${name}`, options, () => check(ctx().store));
  run('M1 completion joins the named parts in order; nothing is visible before', joinsNamedPartsInOrder);
  run('M2 a part with other bytes than declared is never stored', refusesPartsOfOtherBytes);
  run('M3 a part written twice: the completion joins the bytes its token names, or fails', (store) =>
    joinsOnlyWhatTheTokenNames(store, refusesReplacedToken),
  );
  run('M4 an existing key answers exists, is not replaced, and the store says so', keepsAnExistingKey);
  run('M5 abort drops the upload: gone at a part or completion; aborting again is no error', abortDropsTheUpload);
}
