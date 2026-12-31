// A video on a site that takes videos, over a store that cannot stream (src/store/whole-reads.ts): the store says that
// the object has 2 GiB, and no path of the engine reads it whole, whether it knows the size, has a receipt or is asked
// to compare the bytes. A download has the same rule; a small recording is read whole there as ever.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { declareForCatalog } from '../../dist/files/upload/catalog-files.js';
import { BodyBudget } from '../../dist/files/upload/body-budget.js';
import { storeSingle } from '../../dist/files/upload/single.js';
import { checkLarge, storedState } from '../../dist/files/upload/stored.js';
import { requireSharedObject } from '../../dist/publish/object-copy.js';
import { putFileVerified } from '../../dist/publish/upload-files.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { NotStreamed, checkStoredFile, getWhole } from '../../dist/store/whole-reads.js';
import { smallVideo } from '../helpers/video.js';
import { mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

const GiB = 1024 ** 3;
const SHA = 'a'.repeat(64);
const DIGEST = `sha256:${SHA}`;
const SETTINGS = resolveDataSettings({ files: { allow: ['video'], limits: { video: { maxBytes: 2 * GiB } } } });

/** A store that reads whole objects only, and holds a video and a download of `size` bytes. */
function unstreamed(size, { hasHead = true } = {}) {
  const memory = createMemoryStore();
  const asked = [];
  const isLarge = (key) => /\.(?:mp4|fwdl)$/.test(key);
  const whole = (name) => async (key, options) => {
    if (isLarge(key)) asked.push(`${name} ${key}`);
    return memory[name](key, options);
  };
  const head = async (key) => (isLarge(key) ? { status: 'ok', size, token: '"x"' } : memory.head(key));
  const store = {
    kind: 'test',
    get: whole('get'),
    getIfNoneMatch: whole('getIfNoneMatch'),
    putCreateOnly: memory.putCreateOnly,
    putIfMatch: memory.putIfMatch,
    ...(hasHead ? { head } : {}),
  };
  return { store, asked, memory };
}

const videoOf = (bytes) => {
  const declared = declareForCatalog({ settings: SETTINGS }, { sha256: SHA, bytes, ext: 'mp4' });
  assert.ok(declared.ok, JSON.stringify(declared));
  return declared.file;
};

describe('the files API', { timeout: 60_000 }, () => {
  let t;
  let made;
  before(async () => (t = await startUploadApi()));
  after(() => t?.close());
  beforeEach(() => {
    made = unstreamed(2 * GiB);
    t.use(made.store, SETTINGS);
  });

  for (const ext of ['mp4', 'fwdl']) {
    test(`a download of a .${ext} file by its hash is refused, unread`, async () => {
      const response = await request(t, `${SHA}.${ext}`);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error.code, 'FILE_NOT_STREAMED');
      assert.deepEqual(made.asked, []);
    });
  }

  test('the batch check of a small one without its receipt says why, unread and without its key', async () => {
    made = unstreamed(5000);
    t.use(made.store, SETTINGS);
    const at = `${t.api.base}/api/sites/acme/media/files/batch`;
    const body = JSON.stringify({ operation: 'check', objects: [{ sha256: SHA, bytes: 5000, ext: 'mp4' }] });
    const headers = { 'content-type': 'application/json' };
    const response = await request(t, at, { method: 'POST', headers, body });
    const { error } = await response.json();
    assert.deepEqual([response.status, error.code], [503, 'FILE_NOT_STREAMED']);
    assert.ok(!error.message.includes(SHA));
    assert.deepEqual(made.asked, []);
  });

  test('a recording is still sent from such a store', async () => {
    const bytes = mp3Bytes(5000);
    await made.memory.putCreateOnly(`media/${sha256Of(bytes)}.mp3`, bytes);
    const response = await request(t, `${sha256Of(bytes)}.mp3`);
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
  });
});

const key = `media/${SHA}.mp4`;
const upload = { key, file: { path: '/nowhere.mp4', bytes: 5000, sha256: SHA }, contentType: 'video/mp4' };
/** Every other way to a whole read of a stored file. */
const READS = {
  'its size, asked of a store without `head`': () => {
    const made = unstreamed(5000, { hasHead: false });
    return { ...made, work: storedState(made.store, videoOf(5000), false) };
  },
  'the check of a small object': (made) => ({ ...made, work: storedState(made.store, videoOf(5000), true) }),
  'the check of a large object': (made) => ({ ...made, work: checkLarge(made.store, videoOf(2 * GiB), {}, 'unknown') }),
  'the same without its hash': (made) => ({
    ...made,
    work: checkLarge(made.store, videoOf(2 * GiB), {}, 'written-now'),
  }),
  'the comparison of a reviewed file': (made) => ({
    ...made,
    work: requireSharedObject(made.store, { key, digest: DIGEST }),
  }),
  'an upload of a publication': (made) => ({ ...made, work: putFileVerified(made.store, upload, true) }),
  'the comparison itself': (made) => ({ ...made, work: checkStoredFile(made.store, key, DIGEST, '"etag"') }),
  'a plain read': (made) => ({ ...made, work: getWhole(made.store, key) }),
};
for (const [what, start] of Object.entries(READS)) {
  test(`${what}: refused, unread`, { timeout: 30_000 }, async () => {
    const { asked, work } = start(unstreamed(what.includes('large') || what.includes('hash') ? 2 * GiB : 5000));
    await assert.rejects(work, NotStreamed);
    assert.deepEqual(asked, []);
  });
}

test('a whole upload of a video that is stored already: refused, the stored one unread', async () => {
  const body = smallVideo('again');
  const declared = { sha256: sha256Of(body), bytes: body.length, ext: 'mp4' };
  const { file } = declareForCatalog({ settings: SETTINGS }, declared);
  const { getStream: _streams, get, ...rest } = createMemoryStore();
  const asked = [];
  const store = {
    ...rest,
    get(at, options) {
      if (at === file.key) asked.push(at);
      return get(at, options);
    },
  };
  const context = { site: { id: 'acme', store }, purpose: 'catalog', bodies: new BodyBudget(), run: {} };
  assert.deepEqual(await storeSingle(context, file, body), { status: 'present', created: true });
  await assert.rejects(storeSingle(context, file, body), NotStreamed);
  assert.deepEqual(asked, []);
});
