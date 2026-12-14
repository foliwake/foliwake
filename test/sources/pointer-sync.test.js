// Pointer files through a source (file-layer §4, slice 4d): local-markdown offers `<file>.ptr` in place of the file
// it stands for, so the snapshot holds the pointer and never the real file beside it; the engine accepts it as the
// data link's media and renders the page from the pointer alone (the store is asked at preview and publish). The
// item digest follows the pointer: a new pointer is a change, an edit of the ignored real file is not. A pointer over
// 1 KiB is refused. The cli-push source reads pushed folders with the same reader.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { pointerBytes } from '../../dist/files/pointer.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { dataDownloadExtensions, dataMaxBytesOf, dataMediaTypeOf } from '../../dist/sources/plugin-helpers.js';
import { readManifest, snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { siteWith } from '../content/data-helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const PAGE = '---\nid: talk\npath: /talk\ntitle: Talk\n---\n# Talk\n\n[Listen](./audio/talk.mp3)\n';
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(5000, 1)]);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: 'audio/mpeg' });

let deployment;
let registry;
const dirs = [];
before(async () => {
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
const sync = (site) => syncSource(site, 'content', { ...options(), dataExtensions: ['.mp3'] });

async function talkDigest(site, synced) {
  const manifest = await readManifest(site, 'content', synced.snapshot);
  return manifest.items.find((item) => item.page_id === 'talk').digest;
}

test('the snapshot holds the pointer, never the real file beside it; the page renders from the pointer', async () => {
  const { dir, site } = await talkSite({ 'audio/talk.mp3': MP3, 'audio/talk.mp3.ptr': pointerOf(MP3) });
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
  const moved = await sync(site);
  assert.equal(moved.status, 'selected', JSON.stringify(moved.diagnostics));
  assert.notEqual(await talkDigest(site, moved), before, 'a new pointer is a change of the page');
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
