// The CLI's file commands against the files API (file-layer §6.3, §8.4, slice 4d), over HTTP on a memory store:
// `asset add` writes a pointer only after the server said `present` (an interrupted add leaves none); a folder push
// carries pointers in place of large files and its second run over an unchanged folder reads 0 file bytes, while
// `--verify` reads them all; `asset push` writes pointers beside large files; `asset status` asks with the `check`
// batch, which begins no upload; `asset fetch` fills the user's cache, checked, and writes beside on request.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { pushInput, pushedPath } from '../../dist/core/sources/push-schema.js';
import { addAsset, assetStatus, fetchAssets } from '../../dist/files/local/assets.js';
import { pushAssets, pushFolder } from '../../dist/files/local/folder-assets.js';
import { openHashCache } from '../../dist/files/local/hash-cache.js';
import { cacheableFile } from '../../dist/files/local/hash-trust.js';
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
/** Whether the hash cache may hit for this file of the folder (a trusted file system, fine timestamps). */
const hashCacheHits = async (root, file) => {
  const absolute = path.join(root, file);
  return cacheableFile(absolute, await stat(absolute, { bigint: true }));
};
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

// The acceptance "a second push of an unchanged folder reads 0 file bytes", precisely: 0 bytes of the large files
// (those behind pointers or over the threshold, the only ones it hashes). It still reads the pointer files (at most
// 1 KiB each, once, to check them; it sends those checked bytes) and the files it carries inline (pages, small data
// files), to send them.
test('a folder push carries pointers; again unchanged it reads no byte of its large files', async (context) => {
  const audio = mp3Bytes(300 * KB);
  const old = mp3Bytes(5 * KB);
  await store.putCreateOnly(`media/${sha256Of(old)}.mp3`, old, 'audio/mpeg');
  const geojson = '{"type":"FeatureCollection","features":[]}';
  const root = await folderWith({
    'p.md': PAGE,
    'audio/a.mp3': audio,
    'audio/b.mp3.ptr': pointerBytes(pointerOf(old)),
    'data/small.geojson': geojson,
    'notes.docx': 'not pushed',
  });
  if (!(await hashCacheHits(root, 'audio/a.mp3'))) return context.skip('the cache does not trust this file system');
  await sleep(SETTLE_MS);
  const indexFile = path.join(root, '..', `${path.basename(root)}-index.json`);
  const push = async (trust) => {
    const cache = await openHashCache({ indexFile, trust });
    const pushed = await pushFolder(t.client(), root, { cache, thresholdBytes: 100 * KB, carries });
    await cache.save();
    return { ...pushed, large: cache.bytesRead() };
  };
  const first = await push(true);
  assert.deepEqual(
    first.files.map((file) => file.path),
    ['audio/a.mp3.ptr', 'audio/b.mp3.ptr', 'data/small.geojson', 'p.md'],
  );
  assert.deepEqual(first.files[0].bytes, pointerBytes(pointerOf(audio)));
  assert.equal(first.sent, audio.length);
  assert.equal(first.large, audio.length);
  const files = first.files.map((file) => ({ path: file.path, data: file.bytes.toString('base64') }));
  const input = { site: 'acme', source: 'content', files, expect: { selected: null } };
  assert.equal(pushInput.safeParse(input).success, true, 'sources.push takes what the folder push carries');

  const second = await push(true);
  assert.equal(second.large, 0, 'an unchanged folder: no byte of its large files read');
  const pointerSize = pointerBytes(pointerOf(old)).length;
  const carried = Buffer.byteLength(PAGE) + Buffer.byteLength(geojson); // pointers are sent as checked, not read again
  assert.deepEqual(second.read, { pointers: pointerSize, inline: carried });
  assert.equal(second.sent, 0);
  const verified = await push(false);
  assert.equal(verified.large, audio.length, '--verify reads every large file');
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

test('a cached digest never writes a durable pointer: asset push reads the file again first', async (context) => {
  const audio = mp3Bytes(300 * KB);
  const other = mp3Bytes(300 * KB);
  await store.putCreateOnly(`media/${sha256Of(other)}.mp3`, other, 'audio/mpeg');
  const root = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio });
  if (!(await hashCacheHits(root, 'a.mp3'))) return context.skip('the cache does not trust this file system');
  await sleep(SETTLE_MS);
  const indexFile = path.join(work, `${path.basename(root)}-stale.json`);
  const first = await openHashCache({ indexFile, trust: true });
  await first.hash(path.join(root, 'a.mp3'));
  await first.save();
  // A stale entry, signed with this user's own key (the strongest case: a forged one fails its signature).
  const secret = await readFile(path.join(work, 'key'));
  const index = JSON.parse(await readFile(indexFile, 'utf8'));
  const [key] = Object.keys(index.entries);
  const fields = index.entries[key].split(' ').slice(0, 5);
  fields[4] = sha256Of(other);
  const mac = createHmac('sha256', secret)
    .update(`${key} ${fields.join(' ')}`)
    .digest('hex');
  index.entries[key] = `${fields.join(' ')} ${mac}`;
  await writeFile(indexFile, JSON.stringify(index));
  const cache = await openHashCache({ indexFile, trust: true });
  const pushed = await pushAssets(t.client(), root, { cache, thresholdBytes: 100 * KB });
  assert.deepEqual(pushed.written, [], 'no pointer from the stale digest');
  assert.match(pushed.problems.join('\n'), /a\.mp3: changed since it was hashed/);
  await assert.rejects(readFile(path.join(root, 'a.mp3.ptr')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(root, '.gitignore')), { code: 'ENOENT' }, 'a refused file is not ignored');
  assert.equal(pushed.reread, audio.length, 'the bytes read again are counted');
});

test('every asset push ignores a pointed file in git, also after an interrupted one', async () => {
  const audio = mp3Bytes(150 * KB);
  await store.putCreateOnly(`media/${sha256Of(audio)}.mp3`, audio, 'audio/mpeg');
  const root = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio, 'a.mp3.ptr': pointerBytes(pointerOf(audio)) });
  const cache = await openHashCache({ indexFile: path.join(work, 'ignore-index.json'), trust: false });
  await pushAssets(t.client(), root, { cache, thresholdBytes: 100 * KB });
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), '/a.mp3\n');
});

test('a .gitignore that is a link is never written through; a name with a line break gets no pointer', async () => {
  const audio = mp3Bytes(2 * KB);
  const root = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio, 'b\nc.mp3': audio });
  const outside = path.join(work, 'outside.txt');
  await writeFile(outside, 'keep\n');
  await symlink(outside, path.join(root, '.gitignore'));
  await assert.rejects(addAsset(t.client(), path.join(root, 'a.mp3')), /not a regular file/);
  assert.equal(await readFile(outside, 'utf8'), 'keep\n');
  await assert.rejects(readFile(path.join(root, 'a.mp3.ptr')), { code: 'ENOENT' });
  await assert.rejects(addAsset(t.client(), path.join(root, 'b\nc.mp3')), /line break/);
});

test('fetch replaces a damaged cached copy and never overwrites another file beside the pointer', async () => {
  const audio = mp3Bytes(150 * KB);
  const root = await folderWith({ 'a.mp3': audio, 'b.mp3': audio });
  await addAsset(t.client(), path.join(root, 'a.mp3'));
  await addAsset(t.client(), path.join(root, 'b.mp3'));
  await rm(path.join(root, 'a.mp3'));
  const cached = path.join(work, 'user-cache', 'files', 'sha256', sha256Of(audio).slice(0, 2), sha256Of(audio));
  await mkdir(path.dirname(cached), { recursive: true });
  await writeFile(cached, Buffer.alloc(audio.length, 0)); // same size, other bytes
  const different = mp3Bytes(100);
  await writeFile(path.join(root, 'b.mp3'), different);
  const fetched = await fetchAssets(t.client(), root, { beside: true });
  assert.deepEqual(fetched.fetched[0], { path: 'a.mp3', downloaded: true, beside: true }, 'damaged copy fetched again');
  assert.deepEqual(await readFile(path.join(root, 'a.mp3')), audio);
  assert.deepEqual(await readFile(path.join(root, 'b.mp3')), different, 'an existing file is left as it is');
  assert.match(fetched.problems.join('\n'), /b\.mp3: a different file is already there/);
});

test('records, sidecars and prepared companions never go behind a pointer, however low the threshold', async () => {
  const big = 'x'.repeat(2048);
  const root = await folderWith({
    '.git/HEAD': 'x',
    'map.geojson': '{"type":"FeatureCollection","features":[]}',
    'map.geojson.companions.json': `{"schema":"data-companions/1","companions":[],"pad":"${big}"}`,
    'talk.mp3': mp3Bytes(100),
    'talk.mp3.source.json': `{"pad":"${big}"}`,
    'map.shp.zip': big,
    'notes.json': `{"pad":"${big}"}`,
  });
  const cache = await openHashCache({ indexFile: path.join(work, 'reserved-index.json'), trust: false });
  const pushed = await pushAssets(t.client(), root, { cache, thresholdBytes: 1024 });
  assert.deepEqual(
    pushed.outcomes.map((outcome) => outcome.blob.path),
    ['notes.json'],
    'only a data file of its own (text) is a candidate',
  );
  for (const reserved of ['map.geojson.companions.json', 'talk.mp3.source.json', 'map.shp.zip']) {
    await assert.rejects(readFile(path.join(root, `${reserved}.ptr`)), { code: 'ENOENT' }, reserved);
    await assert.rejects(addAsset(t.client(), path.join(root, reserved)), /not a data file/, reserved);
  }
  assert.doesNotMatch(await readFile(path.join(root, '.gitignore'), 'utf8'), /companions|source\.json|shp/);
});

test('fetch --beside ignores a matching file already there; --file without a pointer is reported', async () => {
  const audio = mp3Bytes(150 * KB);
  const root = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio });
  await addAsset(t.client(), path.join(root, 'a.mp3'));
  await writeFile(path.join(root, '.gitignore'), ''); // as if an earlier fetch stopped before its ignore rule
  const fetched = await fetchAssets(t.client(), root, { beside: true });
  assert.deepEqual(fetched.problems, []);
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), '/a.mp3\n');
  const none = await fetchAssets(t.client(), root, { beside: false, only: path.join(root, 'b.mp3') });
  assert.match(none.problems.join('\n'), /b\.mp3: no pointer stands for it/);
});

test('a table a collection reads goes inline in a folder push, also above the pointer threshold', async () => {
  const { collectionTablePaths } = await import('../../dist/collections/site-code.js');
  const rows = ['id,title', ...Array.from({ length: 12_000 }, (_, i) => `row-${i},A title of row ${i}`)];
  const csv = `${rows.join('\n')}\n`;
  assert.ok(Buffer.byteLength(csv) > 256 * KB, 'over the default threshold');
  const code = await folderWith({
    'models/event.json': JSON.stringify({
      schema: 'foliwake-model/1',
      key: 'id',
      fields: [
        { name: 'id', type: 'string', public: true },
        { name: 'title', type: 'string', public: true },
      ],
      display: { label: 'title' },
    }),
    'collections/events.json': JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'event',
      from: { source: 'content', path: 'data/events.csv' },
      rows: { acknowledge: 'every row of events is public' },
    }),
  });
  const tables = await collectionTablePaths(code, 'content');
  assert.deepEqual(tables, ['data/events.csv']);
  assert.deepEqual(await collectionTablePaths(code, 'other'), []);
  const root = await folderWith({ 'p.md': PAGE.replace(/\[Talk\].*\n/, 'Text.\n'), 'data/events.csv': csv });
  const cache = await openHashCache({ indexFile: path.join(work, `${path.basename(root)}-index.json`) });
  const pushed = await pushFolder(t.client(), root, { cache, carries, tables });
  assert.deepEqual(
    pushed.files.map((file) => file.path),
    ['data/events.csv', 'p.md'],
  );
  assert.equal(pushed.files[0].bytes.toString('utf8'), csv, 'the table itself, never a pointer');
  assert.equal(pushed.sent, 0, 'no blob uploaded');
  const files = pushed.files.map((file) => ({ path: file.path, data: file.bytes.toString('base64') }));
  assert.equal(
    pushInput.safeParse({ site: 'acme', source: 'content', files, expect: { selected: null } }).success,
    true,
  );
  const untold = await pushFolder(t.client(), root, { cache, carries });
  assert.deepEqual(
    untold.files.map((file) => file.path),
    ['data/events.csv.ptr', 'p.md'],
    'without the tables a large CSV is a pointer (the case this option prevents)',
  );
  const pointer = await folderWith({ 'data/events.csv.ptr': pointerBytes(pointerOf(Buffer.from(csv))) });
  await assert.rejects(
    pushFolder(t.client(), pointer, { cache, carries, tables }),
    /data\/events\.csv\.ptr: a table a collection reads cannot be a pointer/,
  );
});
