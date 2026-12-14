// The CLI's file commands against the files API (file-layer §6.3, §8.4, slice 4d), over HTTP on a memory store:
// `asset add` writes a pointer only after the server said `present` (an interrupted add leaves none); a folder push
// carries pointers in place of large files and its second run over an unchanged folder reads 0 file bytes, while
// `--verify` reads them all; `asset push` writes pointers beside large files; `asset status` asks with the `check`
// batch, which begins no upload; `asset fetch` fills the user's cache, checked, and writes beside on request.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { pushInput, pushedPath } from '../../dist/core/sources/push-schema.js';
import { addAsset, assetStatus, fetchAssets } from '../../dist/files/local/assets.js';
import { pushAssets, pushFolder } from '../../dist/files/local/folder-assets.js';
import { openHashCache } from '../../dist/files/local/hash-cache.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

const KB = 1024;
/** Longer than the hash cache's racy margin. */
const SETTLE_MS = 2300;
const PAGE = '---\nid: p\npath: /p\ntitle: P\n---\n# P\n\n[Talk](./audio/a.mp3) [Old](./audio/b.mp3)\n';

let t;
let store;
let work;
before(async () => {
  t = await startUploadApi({ partBytes: 64 * KB });
  work = await mkdtemp(path.join(os.tmpdir(), 'foliwake-assets-'));
  process.env.FOLIWAKE_CACHE_DIR = path.join(work, 'user-cache');
});
after(async () => {
  delete process.env.FOLIWAKE_CACHE_DIR;
  await t.close();
  await rm(work, { recursive: true, force: true });
});
beforeEach(() => {
  store = createMemoryStore();
  t.use(store);
});

async function folderWith(files) {
  const root = await mkdtemp(path.join(work, 'folder-'));
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  return root;
}

const pointerOf = (bytes) => ({ sha256: sha256Of(bytes), bytes: bytes.length, type: 'audio/mpeg' });
const carries = (file) => pushedPath.safeParse(file).success;
const uploadKeys = () => store.keys().filter((key) => key.startsWith('uploads/'));

test('asset add uploads, then writes the pointer and ignores the file in git', async () => {
  const audio = mp3Bytes(200 * KB);
  const root = await folderWith({ '.git/HEAD': 'ref: refs/heads/main\n', 'audio/a.mp3': audio });
  const added = await addAsset(t.client(), path.join(root, 'audio/a.mp3'));
  assert.equal(added.sent, audio.length);
  assert.deepEqual(await readFile(path.join(root, 'audio/a.mp3.ptr')), pointerBytes(pointerOf(audio)));
  assert.equal(await readFile(path.join(root, 'audio/.gitignore'), 'utf8'), '/a.mp3\n');
  assert.equal((await store.head(`media/${sha256Of(audio)}.mp3`)).status, 'ok');
  const again = await addAsset(t.client(), path.join(root, 'audio/a.mp3'));
  assert.equal(again.sent, 0, 'stored already: nothing sent');
  assert.equal(await readFile(path.join(root, 'audio/.gitignore'), 'utf8'), '/a.mp3\n', 'one line only');
});

test('an interrupted add leaves no pointer to a missing blob; an older pointer stays as it was', async () => {
  const older = pointerBytes(pointerOf(mp3Bytes(10)));
  const root = await folderWith({ 'a.mp3': mp3Bytes(300 * KB), 'b.mp3': mp3Bytes(300 * KB), 'b.mp3.ptr': older });
  const stop = (n) => {
    if (n === 2) throw new Error('interrupted');
  };
  const client = t.client(t.ownerKey, { onPart: stop });
  await assert.rejects(addAsset(client, path.join(root, 'a.mp3')), /interrupted/);
  await assert.rejects(readFile(path.join(root, 'a.mp3.ptr')), { code: 'ENOENT' });
  await assert.rejects(addAsset(client, path.join(root, 'b.mp3')), /interrupted/);
  assert.deepEqual(await readFile(path.join(root, 'b.mp3.ptr')), older);
  assert.deepEqual(
    store.keys().filter((key) => key.startsWith('media/')),
    [],
  );
});

test('a folder push carries pointers; again unchanged it reads 0 file bytes; --verify reads all', async () => {
  const audio = mp3Bytes(300 * KB);
  const old = mp3Bytes(5 * KB);
  await store.putCreateOnly(`media/${sha256Of(old)}.mp3`, old, 'audio/mpeg');
  const root = await folderWith({
    'p.md': PAGE,
    'audio/a.mp3': audio,
    'audio/b.mp3.ptr': pointerBytes(pointerOf(old)),
    'data/small.geojson': '{"type":"FeatureCollection","features":[]}',
    'notes.docx': 'not pushed',
  });
  await sleep(SETTLE_MS);
  const indexFile = path.join(root, '..', `${path.basename(root)}-index.json`);
  const push = async (trust) => {
    const cache = await openHashCache({ indexFile, trust });
    const pushed = await pushFolder(t.client(), root, { cache, thresholdBytes: 100 * KB, carries });
    await cache.save();
    return { ...pushed, read: cache.bytesRead() };
  };
  const first = await push(true);
  assert.deepEqual(
    first.files.map((file) => file.path),
    ['audio/a.mp3.ptr', 'audio/b.mp3.ptr', 'data/small.geojson', 'p.md'],
  );
  assert.deepEqual(first.files[0].bytes, pointerBytes(pointerOf(audio)));
  assert.equal(first.sent, audio.length);
  assert.equal(first.read, audio.length);
  const files = first.files.map((file) => ({ path: file.path, data: file.bytes.toString('base64') }));
  const input = { site: 'acme', source: 'content', files, expect: { selected: null } };
  assert.equal(pushInput.safeParse(input).success, true, 'sources.push takes what the folder push carries');

  const second = await push(true);
  assert.equal(second.read, 0, 'an unchanged folder: no file byte read');
  assert.equal(second.sent, 0);
  const verified = await push(false);
  assert.equal(verified.read, audio.length, '--verify reads every large file');
  assert.equal(verified.sent, 0);
});

test('asset push writes pointers beside large files; a pointer whose local file differs is a problem', async () => {
  const audio = mp3Bytes(300 * KB);
  const other = mp3Bytes(300 * KB);
  const root = await folderWith({
    'audio/a.mp3': audio,
    'audio/b.mp3': other,
    'audio/b.mp3.ptr': pointerBytes(pointerOf(audio)),
  });
  const cache = await openHashCache({ indexFile: path.join(root, 'index.json'), trust: false });
  const pushed = await pushAssets(t.client(), root, { cache, thresholdBytes: 100 * KB });
  assert.deepEqual(pushed.written, [path.join(root, 'audio/a.mp3.ptr')]);
  assert.deepEqual(await readFile(path.join(root, 'audio/a.mp3.ptr')), pointerBytes(pointerOf(audio)));
  assert.equal(pushed.problems.length, 1);
  assert.match(pushed.problems[0], /CONTENT_POINTER_MISMATCH: audio\/b\.mp3/);
});

test('asset status asks with a check batch: missing begins no upload; then present, cached, unused', async () => {
  const audio = mp3Bytes(300 * KB);
  const root = await folderWith({
    'p.md': PAGE,
    'audio/a.mp3': audio,
    'audio/a.mp3.ptr': pointerBytes(pointerOf(audio)),
    'audio/c.mp3.ptr': pointerBytes(pointerOf(audio)),
  });
  const missing = await assetStatus(t.client(), root);
  assert.deepEqual(
    missing.states.map((state) => [state.path, state.store, state.unused]),
    [
      ['audio/a.mp3', 'missing', false],
      ['audio/c.mp3', 'missing', true],
    ],
  );
  assert.deepEqual(uploadKeys(), [], 'asking began no upload session');
  await addAsset(t.client(), path.join(root, 'audio/a.mp3'));
  await fetchAssets(t.client(), root, { beside: false, only: path.join(root, 'audio/a.mp3') });
  const present = await assetStatus(t.client(), root);
  assert.deepEqual(
    present.states.map((state) => [state.path, state.store, state.cached]),
    [
      ['audio/a.mp3', 'present', true],
      ['audio/c.mp3', 'present', true],
    ],
  );
});

test('asset fetch fills the cache (checked) and writes the file beside its pointer on request', async () => {
  const audio = mp3Bytes(150 * KB);
  const root = await folderWith({ 'a.mp3': audio });
  await addAsset(t.client(), path.join(root, 'a.mp3'));
  await rm(path.join(root, 'a.mp3'));
  const first = await fetchAssets(t.client(), root, { beside: true });
  assert.deepEqual(first.fetched, [{ path: 'a.mp3', downloaded: true, beside: true }]);
  assert.deepEqual(await readFile(path.join(root, 'a.mp3')), audio);
  const second = await fetchAssets(t.client(), root, { beside: true });
  assert.deepEqual(second.fetched, [{ path: 'a.mp3', downloaded: false, beside: false }]);
});

test('the download route answers stored bytes only, with the registry type', async () => {
  const audio = mp3Bytes(2 * KB);
  await store.putCreateOnly(`media/${sha256Of(audio)}.mp3`, audio, 'audio/mpeg');
  const found = await request(t, `${sha256Of(audio)}.mp3`, { token: t.authorKey });
  assert.equal(found.status, 200);
  assert.equal(found.headers.get('content-type'), 'audio/mpeg');
  assert.equal(sha256Of(Buffer.from(await found.arrayBuffer())), sha256Of(audio));
  const absent = await request(t, `${'b'.repeat(64)}.mp3`);
  assert.equal(absent.status, 404);
  assert.equal((await absent.json()).error.code, 'FILE_NOT_STORED');
  const kind = await request(t, `${sha256Of(audio)}.exe`);
  assert.equal(kind.status, 422);
  const unsigned = await fetch(`${t.api.base}/api/sites/acme/files/${sha256Of(audio)}.mp3`);
  assert.equal(unsigned.status, 401);
});
