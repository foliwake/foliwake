// Indexed files on the upload paths (docs/contracts/files-api.md): the engine reads every block before it accepts one.
// A file with a good head and a broken tail is refused by the single PUT, at the completion of an upload in parts (on
// a store with multipart writes and on a local folder store), and when it lies in the store without a receipt; nothing
// of it becomes visible and no receipt names it. A file over 64 MiB goes another way (large-client.test.js).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { addAsset } from '../../dist/files/local/assets.js';
import { uploadFile } from '../../dist/files/upload/client.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { FWIX_TYPE, INDEXED_DATA, indexedFile, indexedFileOfSize, withBrokenTail } from './indexed-helpers.js';
import { MiB, batch, localFile, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

const PART = 128 * 1024;
const INVALID = { code: 'CONTENT_DATA_INVALID' };

describe('indexed uploads', { timeout: 180_000 }, () => {
  let t;
  let store;
  let good;
  let broken;
  before(async () => {
    t = await startUploadApi({ partBytes: PART });
    good = await indexedFile();
    broken = withBrokenTail(good);
  });
  after(async () => {
    closeLocalStores();
    await t.close();
  });
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store, INDEXED_DATA);
  });

  const keyOf = (bytes) => `media/${sha256Of(bytes)}.fwix`;
  const receiptOf = (bytes) => `file-facts/v1/${sha256Of(bytes)}.json`;
  const declared = (bytes) => ({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwix' });

  async function refusedLeavesNothing(bytes, target = store) {
    assert.equal((await target.head(keyOf(bytes))).status, 'missing', 'the object is not visible');
    assert.equal((await target.head(receiptOf(bytes))).status, 'missing', 'no receipt names it');
  }

  // A file of several 4 MiB windows, uploaded and, in other bytes, found in the store without a receipt.
  async function checksLargerThanItsWindows(target) {
    const large = await indexedFile({ records: 900, payloadBytes: 10_000 });
    assert.ok(large.length > 8 * MiB);
    const uploaded = await uploadFile(t.client(), await localFile(t.scratch, 'large.fwix', large));
    assert.equal(uploaded.status, 'present');
    const other = withBrokenTail(large);
    await assert.rejects(uploadFile(t.client(), await localFile(t.scratch, 'large-broken.fwix', other)), INVALID);
    const found = await indexedFile({ records: 900, payloadBytes: 10_000 });
    const foundBroken = withBrokenTail(found);
    for (const bytes of [found, foundBroken]) await target.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
    const { body } = await batch(t, [declared(found), declared(foundBroken)]);
    assert.deepEqual(
      body.objects.map(({ status }) => status),
      ['present', 'refused'],
    );
  }

  test('a site that does not name the kind refuses the upload before any byte', async () => {
    t.use(store, resolveDataSettings({ files: {} }));
    const { body } = await batch(t, [declared(good)]);
    assert.equal(body.objects[0].code, 'FILE_KIND_NOT_ALLOWED');
    assert.deepEqual(writesOf(store), []);
  });

  test('in parts: a good file is stored with its type and receipt, by the spool, never by multipart', async () => {
    const file = await localFile(t.scratch, 'good.fwix', good);
    assert.deepEqual(await uploadFile(t.client(), file), { status: 'present', sent: good.length });
    const object = await store.get(keyOf(good));
    assert.equal(sha256Of(object.body), file.sha256);
    assert.equal(object.contentType, FWIX_TYPE);
    const receipt = JSON.parse((await store.get(receiptOf(good))).body);
    assert.deepEqual(receipt.checked, [{ format: 'fwix', checker: 1 }]);
    assert.equal(store.log.filter(([op]) => op === 'createMultipart').length, 0);
  });

  test('in parts: a broken tail is refused at completion', async () => {
    const file = await localFile(t.scratch, 'broken.fwix', broken);
    await assert.rejects(uploadFile(t.client(), file), INVALID);
    await refusedLeavesNothing(broken);
  });

  test('in parts on a local folder store: the same', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-indexed-store-'));
    try {
      const endpoint = pathToFileURL(path.join(root, 'storage')).href;
      const keys = { accessKeyId: 'x', secretAccessKey: 'x' };
      const local = openStore({ endpoint, bucket: 'indexed', region: 'us-east-1', ...keys });
      await ensureBucket(local);
      t.use(local, INDEXED_DATA);
      await assert.rejects(uploadFile(t.client(), await localFile(t.scratch, 'b2.fwix', broken)), INVALID);
      await refusedLeavesNothing(broken, local);
      const stored = await uploadFile(t.client(), await localFile(t.scratch, 'g2.fwix', good));
      assert.equal(stored.status, 'present');
      await checksLargerThanItsWindows(local);
    } finally {
      closeLocalStores();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the single PUT: a broken tail is refused, a good file stored', async () => {
    const put = (bytes) => request(t, `${sha256Of(bytes)}.fwix`, { method: 'PUT', body: bytes });
    const small = await indexedFile({ records: 140, payloadBytes: 1000 });
    const whole = await startUploadApi({ partBytes: MiB });
    try {
      whole.use(store, INDEXED_DATA);
      const refused = await request(whole, `${sha256Of(broken)}.fwix`, { method: 'PUT', body: broken });
      assert.equal(refused.status, 422);
      assert.equal((await refused.json()).error.code, INVALID.code);
      await refusedLeavesNothing(broken);
      const taken = await request(whole, `${sha256Of(small)}.fwix`, { method: 'PUT', body: small });
      assert.equal(taken.status, 200, await taken.text());
    } finally {
      await whole.close();
    }
    const tooLong = await put(good); // over this listener's part size: the single PUT does not take it
    assert.equal(tooLong.ok, false);
    await tooLong.arrayBuffer();
  });

  test('a broken object already in the store is never present, and gets no receipt', async () => {
    await store.putCreateOnly(keyOf(broken), broken, FWIX_TYPE);
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    const { body } = await batch(t, [declared(broken), declared(good)]);
    assert.deepEqual(
      body.objects.map(({ status, code }) => [status, code]),
      [
        ['refused', INVALID.code],
        ['present', undefined],
      ],
    );
    assert.equal((await store.head(receiptOf(broken))).status, 'missing');
    assert.equal((await store.head(receiptOf(good))).status, 'ok');
  });

  test('a store that ignores ranges is an error of the store, not a verdict on the file', async () => {
    await store.putCreateOnly(keyOf(good), good, FWIX_TYPE);
    const rangeless = { ...store, getStream: (key) => store.getStream(key) };
    t.use(rangeless, INDEXED_DATA);
    const { body } = await batch(t, [declared(good)]);
    assert.notEqual(body.objects?.[0]?.status, 'present');
    assert.notEqual(body.objects?.[0]?.code, INVALID.code);
    assert.equal((await store.head(receiptOf(good))).status, 'missing');
  });

  test('over 64 MiB a file goes in parts; over the limit of the site it is refused before any byte', async () => {
    const limits = { indexed: { maxBytes: 2048 * MiB } };
    t.use(store, resolveDataSettings({ files: { allow: ['indexed'], limits } }));
    const asked = async (bytes) =>
      (await batch(t, [{ sha256: sha256Of(String(bytes)), bytes, ext: 'fwix' }])).body.objects[0];
    assert.equal((await asked(2048 * MiB + 1)).code, 'CONTENT_DATA_TOO_LARGE');
    const modeOf = async ({ upload }) =>
      JSON.parse((await store.get(`uploads/${upload.href.split('/').pop()}.json`)).body).mode;
    const over = await asked(64 * MiB + 1);
    assert.deepEqual([over.status, over.upload.parts, await modeOf(over)], ['missing', 513, 'multipart']);
    const at = await asked(64 * MiB);
    assert.deepEqual([at.status, at.upload.parts, await modeOf(at)], ['missing', 512, 'spool'], 'exactly 64 MiB');
  });

  test('asset add checks the whole file before it sends a byte, and writes no pointer for a broken one', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-indexed-add-'));
    try {
      await mkdir(path.join(root, '.git'));
      const file = path.join(root, 'games.fwix');
      await writeFile(file, broken);
      const offline = t.client(t.ownerKey, { fetch: async () => assert.fail('a request was made') });
      await assert.rejects(addAsset(offline, file), /CONTENT_DATA_INVALID: .*not a valid indexed file/);
      await writeFile(file, withBrokenTail(indexedFileOfSize(64 * MiB + 1)));
      const asks = async (url, init) => {
        assert.match(String(init.body), /"operation":"check"/, 'only a question was sent');
        return fetch(url, init);
      };
      const asking = t.client(t.ownerKey, { fetch: asks });
      await assert.rejects(addAsset(asking, file), /CONTENT_DATA_INVALID: .*not a valid indexed file/);
      await assert.rejects(stat(`${file}.ptr`), { code: 'ENOENT' });
      await writeFile(file, good);
      assert.equal((await addAsset(t.client(), file)).sent, good.length);
      const pointer = JSON.parse(await readFile(`${file}.ptr`, 'utf8'));
      assert.equal(pointer.type, FWIX_TYPE);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
