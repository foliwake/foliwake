// Pointer files through a source (file-layer §4, slice 4d): local-markdown offers `<file>.ptr` in place of the file
// it stands for, so the snapshot holds the pointer and never the real file beside it. Before a snapshot can be
// selected the site's store is asked about each pointer's blob: a missing blob, or a sync that cannot ask the store,
// fails the sync and the selected snapshot stays. The item digest follows the pointer: a new pointer is a change, an
// edit of the ignored real file is not. A failed pointer is never kept by the page cache: correcting only the pointer
// syncs. A pointer over 1 KiB is refused. The cli-push source reads pushed folders with the same reader.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { storeBlobs } from '../../dist/files/pointed.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { dataDownloadExtensions, dataMaxBytesOf, dataMediaTypeOf } from '../../dist/sources/plugin-helpers.js';
import { readManifest, readSelection, snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { siteWith } from '../content/data-helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const PAGE = '---\nid: talk\npath: /talk\ntitle: Talk\n---\n# Talk\n\n[Listen](./audio/talk.mp3)\n';
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(5000, 1)]);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: 'audio/mpeg' });

let deployment;
let registry;
/** The site's store, holding the blobs the tests put there. */
let store;
const dirs = [];
before(async () => {
  store = createMemoryStore();
  deployment = await tempDir('pointer-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function talkSite(files) {
  const dir = await siteWith({ 'talk.md': PAGE, ...files });
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return { dir, site: await makeSite({ dir, sources, registry }) };
}

const options = () => ({ registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null }) });
const sync = (site, blobs = storeBlobs(store, false)) =>
  syncSource(site, 'content', { ...options(), dataExtensions: ['.mp3'], ...(blobs ? { pointerBlobs: blobs } : {}) });
const stored = (bytes) => store.putCreateOnly(`media/${sha(bytes)}.mp3`, bytes, 'audio/mpeg');
const codesOf = (synced) => synced.diagnostics.map((diagnostic) => diagnostic.code);

async function talkDigest(site, synced) {
  const manifest = await readManifest(site, 'content', synced.snapshot);
  return manifest.items.find((item) => item.page_id === 'talk').digest;
}

test('the snapshot holds the pointer, never the real file beside it; the page renders from the pointer', async () => {
  const { dir, site } = await talkSite({ 'audio/talk.mp3': MP3, 'audio/talk.mp3.ptr': pointerOf(MP3) });
  await stored(MP3);
  const first = await sync(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  const files = snapshotFilesDir(site, 'content', first.snapshot);
  assert.deepEqual(await readdir(path.join(files, 'audio')), ['talk.mp3.ptr']);
  const before = await talkDigest(site, first);

  const edited = Buffer.from(MP3);
  edited[100] = 2;
  await writeFile(path.join(dir, 'content', 'audio', 'talk.mp3'), edited);
  const ignored = await sync(site);
  assert.equal(await talkDigest(site, ignored), before, 'the real file beside a pointer is not an input');

  await writeFile(path.join(dir, 'content', 'audio', 'talk.mp3.ptr'), pointerOf(edited));
  await stored(edited);
  const moved = await sync(site);
  assert.equal(moved.status, 'selected', JSON.stringify(moved.diagnostics));
  assert.notEqual(await talkDigest(site, moved), before, 'a new pointer is a change of the page');
});

test('a pointer whose blob is not stored fails the sync; the selected snapshot stays', async () => {
  const other = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4000, 3)]);
  const { dir, site } = await talkSite({ 'audio/talk.mp3.ptr': pointerOf(MP3) });
  await stored(MP3);
  const first = await sync(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  await writeFile(path.join(dir, 'content', 'audio', 'talk.mp3.ptr'), pointerOf(other));
  const missing = await sync(site);
  assert.notEqual(missing.status, 'selected');
  assert.ok(codesOf(missing).includes('CONTENT_POINTER_BLOB_MISSING'), codesOf(missing).join());
  assert.equal((await readSelection(site, 'content')).snapshot, first.snapshot, 'the working snapshot stays');
  const unverified = await sync(site, null);
  assert.notEqual(unverified.status, 'selected');
  assert.ok(codesOf(unverified).includes('CONTENT_POINTER_UNVERIFIED'), codesOf(unverified).join());
});

test('a page the cache gives back still has its pointer checked: unavailable store, absent object', async () => {
  const { dir, site } = await talkSite({ 'audio/talk.mp3.ptr': pointerOf(MP3) });
  await stored(MP3);
  const first = await sync(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  const editOther = (text) =>
    writeFile(path.join(dir, 'content', 'index.md'), `---\nid: home\npath: /\ntitle: ${text}\n---\n# ${text}\n`);
  await editOther('Home 2'); // the talk page is unchanged: the page cache gives it back
  const unavailable = { find: async () => ({ status: 'unavailable', reason: 'test: no store' }) };
  const unverified = await sync(site, unavailable);
  assert.notEqual(unverified.status, 'selected');
  assert.ok(codesOf(unverified).includes('CONTENT_POINTER_UNVERIFIED'), codesOf(unverified).join());
  await editOther('Home 3');
  const empty = storeBlobs(createMemoryStore(), false);
  const missing = await sync(site, empty);
  assert.notEqual(missing.status, 'selected');
  assert.ok(codesOf(missing).includes('CONTENT_POINTER_BLOB_MISSING'), codesOf(missing).join());
  assert.equal((await readSelection(site, 'content')).snapshot, first.snapshot);
});

test('the store is asked once per blob in one sync', async () => {
  const twoLinks = '---\nid: two\npath: /two\ntitle: Two\n---\n# Two\n\n[A](./audio/talk.mp3)\n';
  const { site } = await talkSite({ 'audio/talk.mp3.ptr': pointerOf(MP3), 'two.md': twoLinks });
  await stored(MP3);
  let asked = 0;
  const counting = {
    find(file) {
      asked += 1;
      return storeBlobs(store, false).find(file);
    },
  };
  const synced = await sync(site, counting);
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  assert.equal(asked, 1);
});

test('two pointers naming one hash with different sizes: the wrong size fails, in either order', async () => {
  const wrong = pointerBytes({ sha256: sha(MP3), bytes: MP3.length + 1, type: 'audio/mpeg' });
  for (const links of [
    '[A](./audio/talk.mp3) [B](./audio/other.mp3)',
    '[B](./audio/other.mp3) [A](./audio/talk.mp3)',
  ]) {
    const both = `---\nid: both\npath: /both\ntitle: Both\n---\n# Both\n\n${links}\n`;
    const { site } = await talkSite({
      'audio/talk.mp3.ptr': pointerOf(MP3),
      'audio/other.mp3.ptr': wrong,
      'both.md': both,
    });
    await stored(MP3);
    const synced = await sync(site);
    assert.notEqual(synced.status, 'selected', links);
    assert.ok(codesOf(synced).includes('CONTENT_POINTER_INVALID'), `${links}: ${codesOf(synced).join()}`);
  }
});

test('with a warm page cache, a new page whose pointer has the wrong size for a stored hash still fails', async () => {
  const { dir, site } = await talkSite({ 'audio/talk.mp3.ptr': pointerOf(MP3) });
  await stored(MP3);
  const first = await sync(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  const wrong = pointerBytes({ sha256: sha(MP3), bytes: MP3.length + 1, type: 'audio/mpeg' });
  await writeFile(path.join(dir, 'content', 'audio', 'other.mp3.ptr'), wrong);
  const other = '---\nid: other\npath: /other\ntitle: Other\n---\n# Other\n\n[B](./audio/other.mp3)\n';
  await writeFile(path.join(dir, 'content', 'other.md'), other);
  const synced = await sync(site);
  assert.notEqual(synced.status, 'selected');
  const failed = synced.diagnostics.filter((d) => d.code === 'CONTENT_POINTER_INVALID');
  assert.ok(failed.length > 0, codesOf(synced).join());
  assert.equal((await readSelection(site, 'content')).snapshot, first.snapshot);
});

test('an invalid pointer is not kept by the page cache: correcting only the pointer syncs', async () => {
  const { dir, site } = await talkSite({ 'audio/talk.mp3.ptr': `${pointerOf(MP3).toString().trim()} ` });
  await stored(MP3);
  const broken = await sync(site);
  assert.notEqual(broken.status, 'selected');
  assert.ok(codesOf(broken).includes('CONTENT_POINTER_INVALID'), codesOf(broken).join());
  await writeFile(path.join(dir, 'content', 'audio', 'talk.mp3.ptr'), pointerOf(MP3));
  const fixed = await sync(site);
  assert.equal(fixed.status, 'selected', JSON.stringify(fixed.diagnostics));
});

test('a pointer larger than 1 KiB is refused at sync', async () => {
  const { site } = await talkSite({ 'audio/talk.mp3.ptr': `${' '.repeat(2000)}{}` });
  const synced = await sync(site);
  assert.notEqual(synced.status, 'selected');
  const codes = synced.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes('CONTENT_DATA_TOO_LARGE'), codes.join());
});

test('the plugin helpers know pointer files: JSON, at most 1 KiB, downloaded with the data files', () => {
  assert.equal(dataMediaTypeOf('a/talk.mp3.ptr'), 'application/json');
  assert.equal(dataMaxBytesOf('a/talk.mp3.ptr'), 1024);
  assert.ok(dataDownloadExtensions(['.mp3']).includes('.ptr'));
  assert.deepEqual(dataDownloadExtensions(null), []);
});
