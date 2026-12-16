// A large indexed file is stored before anybody checked it whole (docs/contracts/files-api.md). Its completion checks
// the digest, joins the parts and writes no receipt. No check runs in these tests (large-checks.test.js has them).
// Until a receipt exists no answer says `present`, the download is refused and no pointer resolves to it: by a client
// that asks again, after a completion that died, beside another upload of the same file, and with
// FOLIWAKE_VERIFY_EXISTING=1. Held on the memory store and on SeaweedFS.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { fileKindById } from '../../dist/files/kinds.js';
import { WHOLE_VALIDATION_MAX } from '../../dist/files/limits.js';
import { blobStateProblem, declaredBlobOf, storeBlobs } from '../../dist/files/pointed.js';
import { hasReceipt, writeReceipt } from '../../dist/files/upload/receipts.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { FWIX_TYPE, INDEXED_DATA, withBrokenTail } from './indexed-helpers.js';
import * as large from './large-helpers.js';
import { MiB, request, sha256Of, startUploadApi } from './upload-helpers.js';

const { LARGE_OVER, NOT_CHECKED, asked, completed, downloaded, keyOf, receiptOf } = large;
const kind = fileKindById('indexed');
const blobOf = (bytes) => declaredBlobOf(large.pointerOf(bytes), kind, kind.formats[0]);

async function statusOf(store, key) {
  return (await store.head(key)).status;
}

/** Nothing says the file was accepted: no receipt, no `present`, no download, no pointer. */
async function assertNotAccepted(t, store, bytes) {
  assert.equal(await statusOf(store, receiptOf(bytes)), 'missing', 'no receipt');
  assert.deepEqual(await asked(t, bytes), { sha256: sha256Of(bytes), status: 'unverified' });
  assert.deepEqual(await downloaded(t, bytes), { status: 409, code: 'FILE_NOT_VERIFIED' });
  for (const verifyExisting of [false, true]) {
    const found = await storeBlobs(store, verifyExisting, { largeOver: LARGE_OVER }).find(blobOf(bytes));
    assert.equal(blobStateProblem(found, '"games.fwix"', large.pointerOf(bytes)).code, 'FILE_NOT_VERIFIED');
  }
  assert.equal(await statusOf(store, receiptOf(bytes)), 'missing', 'asking wrote no receipt');
}

async function assertAccepted(t, store, bytes) {
  assert.deepEqual(await asked(t, bytes), { sha256: sha256Of(bytes), status: 'present' });
  const sent = await downloaded(t, bytes);
  assert.equal(sha256Of(sent.bytes), sha256Of(bytes));
  const blobs = storeBlobs(store, false, { largeOver: LARGE_OVER });
  assert.deepEqual(await blobs.find(blobOf(bytes)), { status: 'present' });
}

/** Stored, unverified for every reader, then accepted by its receipt alone. */
async function storedThenAccepted(t, store, bytes) {
  const href = await large.sendParts(t, bytes);
  assert.deepEqual(await completed(t, href), { status: 200, body: { ...NOT_CHECKED, created: true } });
  assert.equal(sha256Of((await store.get(keyOf(bytes))).body), sha256Of(bytes));
  await assertNotAccepted(t, store, bytes);
  assert.deepEqual((await completed(t, href)).body, { status: 'unverified', created: false }, 'asked again');
  await assertNotAccepted(t, store, bytes);
  await writeReceipt(store, blobOf(bytes));
  await assertAccepted(t, store, bytes);
  assert.deepEqual((await completed(t, href)).body, { status: 'present', created: false });
}

describe('a large indexed file without its receipt', { timeout: 120_000 }, () => {
  let t;
  let store;
  let good;
  before(async () => {
    t = await startUploadApi({ partBytes: 256 * large.KiB, largeOver: LARGE_OVER, largeChecks: large.NO_CHECKS });
    good = await large.largeFile();
  });
  after(async () => t.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store, INDEXED_DATA);
  });

  test('is stored by multipart, then unverified everywhere until its receipt exists', async () => {
    await storedThenAccepted(t, store, good);
    assert.equal(store.openUploads(), 0);
  });

  test('a broken tail is stored too, and stays unverified', async () => {
    const broken = withBrokenTail(good);
    const href = await large.sendParts(t, broken);
    assert.equal((await completed(t, href)).body.status, 'unverified');
    await assertNotAccepted(t, store, broken);
  });

  test('parts that are not the declared file are refused, and nothing is stored', async () => {
    const other = await large.largeFile();
    const declared = { ...large.declaredOf(good), bytes: other.length };
    const answer = await request(t, 'batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'upload', objects: [declared] }),
    });
    const { href, parts, partBytes } = (await answer.json()).objects[0].upload;
    for (let n = 1; n <= parts; n += 1) {
      const body = other.subarray((n - 1) * partBytes, n * partBytes);
      const headers = { 'x-part-sha256': sha256Of(body) };
      assert.equal((await request(t, `${href}/parts/${n}`, { method: 'PUT', headers, body })).status, 200);
    }
    const refused = await completed(t, href);
    assert.deepEqual([refused.status, refused.body.error.code], [422, 'UPLOAD_HASH_MISMATCH']);
    assert.equal(await statusOf(store, keyOf(good)), 'missing');
    assert.equal(store.openUploads(), 0);
  });

  test('a completion that stored the file and then failed: asked again it is unverified, never present', async () => {
    const href = await large.sendParts(t, good);
    const lost = large.withMethod(store, 'completeMultipartCreateOnly', async (complete, args) => {
      await complete(...args);
      throw new Error('the answer was lost');
    });
    t.use(lost, INDEXED_DATA);
    assert.deepEqual(await completed(t, href), { status: 200, body: { ...NOT_CHECKED, created: false } });
    t.use(store, INDEXED_DATA);
    await assertNotAccepted(t, store, good);
  });

  test('a session with every part whose object exists, completed by a process that died', async () => {
    const href = await large.sendParts(t, good);
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    assert.deepEqual(await completed(t, href), { status: 200, body: { ...NOT_CHECKED, created: false } });
    await assertNotAccepted(t, store, good);
  });

  test('an upload batch that finds the object begins no session and says unverified', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    assert.deepEqual(await asked(t, good, 'upload'), { sha256: sha256Of(good), ...NOT_CHECKED });
    assert.deepEqual(
      store.keys().filter((key) => key.startsWith('uploads/')),
      [],
    );
  });

  test('an object stored between the first look and the claim: the new session ends, unverified', async () => {
    let looks = 0;
    const appears = large.withMethod(store, 'head', async (head, [key]) => {
      if (key === keyOf(good) && (looks += 1) === 2) await store.putCreateOnly(key, good, FWIX_TYPE);
      return head(key);
    });
    t.use(appears, INDEXED_DATA);
    assert.deepEqual(await asked(t, good, 'upload'), { sha256: sha256Of(good), ...NOT_CHECKED });
    assert.ok(looks >= 2);
  });

  test('FOLIWAKE_VERIFY_EXISTING=1 trusts the receipt of a large file, and reads a smaller file again', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    await writeReceipt(store, blobOf(good));
    const reads = () => store.log.filter(([op, key]) => op === 'getStream' && key === keyOf(good)).length;
    assert.deepEqual(await storedState(store, blobOf(good), true, { largeOver: LARGE_OVER }), { status: 'present' });
    assert.equal(reads(), 0);
    assert.deepEqual(await storedState(store, blobOf(good), true), { status: 'present' });
    assert.ok(reads() > 0, 'not large at the real size: read and checked');
  });

  test('a receipt of another size or an older check does not accept it', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    const file = blobOf(good);
    const base = { version: 1, sha256: file.sha256, bytes: file.bytes, checked: [{ format: 'fwix', checker: 1 }] };
    const wrong = [
      { ...base, bytes: file.bytes + 1 },
      { ...base, checked: [{ format: 'fwix', checker: 0 }] },
      { ...base, checked: [{ format: 'txt', checker: 1 }] },
    ];
    for (const receipt of wrong) {
      const keyed = createMemoryStore();
      await keyed.putCreateOnly(keyOf(good), good, FWIX_TYPE);
      await keyed.putCreateOnly(receiptOf(good), Buffer.from(JSON.stringify(receipt)));
      t.use(keyed, INDEXED_DATA);
      assert.equal((await asked(t, good)).status, 'unverified');
      assert.equal((await downloaded(t, good)).code, 'FILE_NOT_VERIFIED');
    }
  });

  test('a download whose stream fails while its receipt is looked up is refused, and the server goes on', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    let failed = false;
    let cancelled = 0;
    const getStream = async () => {
      const stream = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            failed = true;
            controller.error(new Error('store gone'));
          }, 20);
        },
        cancel: () => void (cancelled += 1),
      });
      return { status: 'ok', size: good.length, stream, token: 't' };
    };
    const slow = large.withMethod(store, 'get', async (get, [key]) => {
      if (key === receiptOf(good)) await sleep(100);
      return get(key);
    });
    t.use({ ...slow, getStream }, INDEXED_DATA);
    assert.deepEqual(await downloaded(t, good), { status: 409, code: 'FILE_NOT_VERIFIED' });
    assert.equal(failed, true, 'the stream failed during the lookup');
    const open = async () => {
      const stream = new ReadableStream({ cancel: () => void (cancelled += 1) });
      return { status: 'ok', size: good.length, stream, token: 't' };
    };
    t.use({ ...slow, getStream: open }, INDEXED_DATA);
    assert.equal((await downloaded(t, good)).code, 'FILE_NOT_VERIFIED');
    assert.equal(cancelled, 1, 'a refused download lets the store go');
  });

  test('a store without multipart uploads that never replace a file refuses it before any byte', async () => {
    const { createMultipart, putPart, completeMultipartCreateOnly, abortMultipart, ...plain } = store;
    const replacing = { ...store, multipartCreateOnly: async () => false };
    for (const unfit of [plain, replacing]) {
      t.use(unfit, INDEXED_DATA);
      const answer = await asked(t, good, 'upload');
      assert.deepEqual([answer.status, answer.code], ['refused', 'FILE_STORE_NO_MULTIPART']);
      assert.deepEqual(store.keys(), []);
    }
  });

  test('an answer about a stored file is not given once the storage or the kinds changed', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    t.state.site.changed = async () => 'storage';
    await assert.rejects(asked(t, good), /503 .*STORAGE_MOVED/);
    t.state.site.changed = async () => 'files';
    await writeReceipt(store, blobOf(good));
    await assert.rejects(asked(t, good), /503 .*FILES_SETTINGS_CHANGED/);
  });
});

describe('at the real size', { timeout: 60_000 }, () => {
  const over = { sha256: 'a'.repeat(64), bytes: WHOLE_VALIDATION_MAX + 1 };
  const file = declaredBlobOf({ ...over, type: FWIX_TYPE }, kind, kind.formats[0]);

  test('a pointer to an object over 64 MiB needs its receipt; the object is not read', async () => {
    const memory = createMemoryStore();
    const store = large.sizedObject(memory, file.key, file.bytes);
    store.getStream = () => assert.fail('the object was read');
    for (const verifyExisting of [false, true]) {
      assert.deepEqual(await storeBlobs(store, verifyExisting).find(file), { status: 'unverified' });
    }
    assert.equal(await hasReceipt(memory, file), false);
  });

  test('the download of an object over 64 MiB needs its receipt; one of 64 MiB is sent', async () => {
    const t = await startUploadApi();
    try {
      t.use(large.sizedObject(createMemoryStore(), file.key, file.bytes), INDEXED_DATA);
      const refused = await request(t, `${over.sha256}.fwix`);
      assert.deepEqual([refused.status, (await refused.json()).error.code], [409, 'FILE_NOT_VERIFIED']);
      t.use(large.sizedObject(createMemoryStore(), file.key, WHOLE_VALIDATION_MAX), INDEXED_DATA);
      const controller = new AbortController();
      const url = `${t.api.base}/api/sites/acme/files/${over.sha256}.fwix`;
      const sent = await fetch(url, {
        headers: { authorization: `Bearer ${t.ownerKey}` },
        signal: controller.signal,
      }).catch((error) => error);
      assert.equal(sent.status, 200);
      controller.abort();
    } finally {
      await t.close();
    }
  });
});

const env = await s3Environment();

describe('a large indexed file on SeaweedFS', { skip: env.skip, timeout: 180_000 }, () => {
  test('in parts of 5 MiB: stored, unverified everywhere, accepted by its receipt', async () => {
    const bucket = await createTestBucket(env);
    const t = await startUploadApi({ partBytes: 5 * MiB, largeOver: LARGE_OVER, largeChecks: large.NO_CHECKS });
    try {
      const store = bucket.makeStore({ timeoutMs: 30_000 });
      t.use(store, INDEXED_DATA);
      const bytes = await large.largeFile(12);
      assert.ok(bytes.length > 10 * MiB);
      await storedThenAccepted(t, store, bytes);
    } finally {
      await t.close();
      await bucket.cleanup();
    }
  });
});
