// The upload server while it checks indexed files (src/files/check-pool behind src/http/files-routes.ts): it answers
// other requests during a hostile file; a client that goes away ends its check; a full pool is 503 FILE_CHECK_BUSY,
// which the client waits out; a check that takes too long or whose thread crashes is 503, stores nothing and leaves the
// upload session open, so the same completion succeeds later. A valid file of exactly 64 MiB is taken, end to end.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { CheckUnfinished } from '../../dist/files/check-pool/unfinished.js';
import { uploadFile } from '../../dist/files/upload/client.js';
import { FWIX_TYPE, INDEXED_DATA, indexedFile, indexedFileOfSize } from './indexed-helpers.js';
import { MiB, batch, localFile, request, sha256Of, startUploadApi } from './upload-helpers.js';

const FAKE = new URL('./check-thread-fake.mjs', import.meta.url);

describe('the upload server while it checks files', { timeout: 240_000 }, () => {
  let t;
  let store;
  let good;
  /** The pool the server uses now; a test sets its own. */
  let pool;
  const own = [];
  const usePool = (options) => {
    pool = new CheckPool(options);
    own.push(pool);
  };
  before(async () => {
    t = await startUploadApi({ partBytes: MiB, checkPool: { check: (each) => pool.check(each) } });
    good = await indexedFile({ records: 140 });
  });
  after(async () => {
    await Promise.all(own.map((each) => each.close()));
    await t.close();
  });
  beforeEach(() => {
    usePool({});
    store = createMemoryStore();
    t.use(store, INDEXED_DATA);
  });

  const keyOf = (bytes) => `media/${sha256Of(bytes)}.fwix`;
  const put = (bytes) => request(t, `${sha256Of(bytes)}.fwix`, { method: 'PUT', body: bytes });
  const codeOf = async (response) => [response.status, (await response.json()).error?.code];
  const nothingStored = () => assert.deepEqual(store.keys(), []);
  /** What every check does on fake threads, whatever the file's label. */
  const behaves = (behaviour, options = {}) => {
    usePool({ script: FAKE, ...options });
    const inner = pool;
    pool = { check: (each) => inner.check({ ...each, label: behaviour }) };
  };

  test('other requests are answered while a hostile file is checked', async () => {
    const hostile = await indexedFile({ records: 60, payload: new Uint8Array(MiB - 100) });
    let finished = false;
    const upload = put(hostile).finally(() => (finished = true));
    let answered = 0;
    while (!finished) {
      const asked = await request(t, 'uploads/up_unknown');
      assert.equal(asked.status, 404, await asked.text());
      await sleep(10);
      if (!finished) answered += 1;
    }
    assert.equal((await upload).status, 200);
    assert.ok(answered >= 5, `${answered} answers during the check`);
  });

  test('a client that goes away ends its check, and the thread takes the next file', async () => {
    const aborted = [];
    behaves('hang', { threads: 1 });
    const { check } = pool;
    pool = { check: (each) => check(each).catch((error) => Promise.reject(aborted.push(error.message) && error)) };
    await new Promise((resolve) => {
      const headers = { authorization: `Bearer ${t.ownerKey}`, 'content-length': good.length };
      const url = `${t.api.base}/api/sites/acme/files/${sha256Of(good)}.fwix`;
      const sending = http.request(url, { method: 'PUT', headers });
      sending.on('error', () => {}).on('close', resolve);
      sending.end(good, () => setTimeout(() => sending.destroy(), 500));
    });
    for (let i = 0; i < 200 && aborted.length === 0; i += 1) await sleep(50);
    assert.deepEqual(aborted, ['the client went away before the answer']);
    nothingStored();
  });

  test('too many uploads at once: 503 FILE_CHECK_BUSY, and the client sends it again until it is taken', async () => {
    behaves('wait:1500', { threads: 1, queuedUploads: 0 });
    const first = put(await indexedFile({ records: 10 }));
    await sleep(500);
    const refused = await put(good);
    const { error } = await refused.json();
    assert.deepEqual([refused.status, error.code, error.retryAfter], [503, 'FILE_CHECK_BUSY', 5]);
    assert.equal(refused.headers.get('retry-after'), '5');
    const file = await localFile(t.scratch, 'busy.fwix', good);
    const uploaded = await uploadFile(t.client(t.ownerKey, { pollMs: 200 }), file);
    assert.equal(uploaded.status, 'present');
    assert.equal((await first).status, 200);
    const impatient = t.client(t.ownerKey, { pollMs: 200, maxWaitMs: 300 });
    const slow = put(await indexedFile({ records: 11 }));
    await sleep(300);
    const other = await localFile(t.scratch, 'other.fwix', await indexedFile({ records: 12 }));
    await assert.rejects(uploadFile(impatient, other), { code: 'FILE_CHECK_BUSY' });
    await slow;
  });

  test('a batch that ends in 503 keeps what its other objects got, and the same batch again completes', async () => {
    const [stored, other] = [good, await indexedFile({ records: 13 })];
    for (const bytes of [stored, other]) await store.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
    const large = await indexedFile({ records: 1200 });
    const declared = [stored, other, large].map((bytes) => ({
      sha256: sha256Of(bytes),
      bytes: bytes.length,
      ext: 'fwix',
    }));
    const receiptOf = async (bytes) => (await store.head(`file-facts/v1/${sha256Of(bytes)}.json`)).status;
    const sessions = () => store.keys().filter((key) => /^uploads\/up_/.test(key));
    const real = pool;
    let asked = 0;
    const busyFor = (size) => ({
      check(each) {
        asked += 1;
        const busy = new CheckUnfinished('FILE_CHECK_BUSY', 'busy');
        return each.source.size === size ? Promise.reject(busy) : real.check(each);
      },
    });
    pool = busyFor(other.length);
    const first = await batch(t, declared);
    assert.deepEqual([first.status, first.body.error.code], [503, 'FILE_CHECK_BUSY']);
    assert.deepEqual([await receiptOf(stored), await receiptOf(other)], ['ok', 'missing'], 'a receipt per object');
    const begun = sessions();
    assert.equal(begun.length, 1, 'the session of the missing object is begun');

    asked = 0;
    pool = busyFor(-1);
    const again = await batch(t, declared);
    assert.equal(again.status, 200);
    assert.deepEqual(
      again.body.objects.map(({ status }) => status),
      ['present', 'present', 'missing'],
    );
    assert.equal(asked, 1, 'the object with a receipt is not checked again');
    assert.deepEqual(sessions(), begun, 'the same session goes on');
    assert.ok(again.body.objects[2].upload.href.includes(begun[0].slice('uploads/'.length, -'.json'.length)));
  });

  test('a check that takes too long or crashes: 503, nothing stored, and the session completes later', async () => {
    const bytes = await indexedFile({ records: 1200 });
    const { body } = await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwix' }]);
    const { href, parts } = body.objects[0].upload;
    for (let n = 1; n <= parts; n += 1) {
      const part = bytes.subarray((n - 1) * MiB, n * MiB);
      const headers = { 'x-part-sha256': sha256Of(part) };
      const sent = await request(t, `${href}/parts/${n}`, { method: 'PUT', headers, body: part });
      assert.equal(sent.status, 200, await sent.text());
    }
    const complete = () => request(t, `${href}/complete`, { method: 'POST' });
    behaves('hang', { deadlineMs: 300 });
    assert.deepEqual(await codeOf(await complete()), [503, 'FILE_CHECK_TIMEOUT']);
    behaves('exit');
    assert.deepEqual(await codeOf(await complete()), [503, 'FILE_CHECK_FAILED']);
    assert.equal((await store.head(keyOf(bytes))).status, 'missing');
    assert.equal((await store.head(`file-facts/v1/${sha256Of(bytes)}.json`)).status, 'missing');
    usePool({});
    assert.equal((await complete()).status, 200);
    assert.equal((await store.head(keyOf(bytes))).status, 'ok');
  });

  test('a valid file of exactly 64 MiB is uploaded, checked and stored', async () => {
    const bytes = indexedFileOfSize(64 * MiB);
    assert.equal(bytes.length, 64 * MiB);
    const large = await startUploadApi({ partBytes: 16 * MiB });
    try {
      large.use(store, INDEXED_DATA);
      const file = await localFile(large.scratch, 'large.fwix', bytes);
      assert.deepEqual(await uploadFile(large.client(), file), { status: 'present', sent: bytes.length });
      assert.deepEqual(await store.head(keyOf(bytes)).then(({ status, size }) => [status, size]), ['ok', bytes.length]);
      assert.equal((await store.head(`file-facts/v1/${file.sha256}.json`)).status, 'ok');
    } finally {
      await large.close();
    }
  });
});
