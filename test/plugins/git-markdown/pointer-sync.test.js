// Pointer files from a Git source (file-layer §4, slice 4d) through the real engine against the forge emulator: a
// page links an MP3 whose pointer `talk.mp3.ptr` is committed beside a real `talk.mp3`; the snapshot holds the
// pointer only, never the real file (sources hand over the pointer), and with its blob in the site's store the
// sync is selected. Renaming the pointer, with the same bytes, changes the snapshot and the page's `data-file-name`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { buildSite } from '../../../dist/content/index.js';
import { storeBlobs } from '../../../dist/files/pointed.js';
import { pointerBytes } from '../../../dist/files/pointer.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { DATA } from '../../content/data-helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { installed, page, removeDir, tempDir } from './helpers.js';

const PROJECT = 'acme/talks';
const MP3 = `ID3${'x'.repeat(3000)}`;
const SHA256 = createHash('sha256').update(MP3).digest('hex');
const POINTER = pointerBytes({
  sha256: SHA256,
  bytes: MP3.length,
  type: 'audio/mpeg',
});
const SETTINGS = { repository: `https://github.com/${PROJECT}`, branch: 'main', subfolder: 'content' };
const talkPage = (file) => page('talk-en', 'Talk', `[Listen](../audio/${file})`, { path: '/talk' });

let forge;
let registry;
const dirs = [];
before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  const files = {
    'content/talk/en.md': talkPage('talk.mp3'),
    'content/audio/talk.mp3': MP3,
    'content/audio/talk.mp3.ptr': POINTER.toString('utf8'),
  };
  await forge.repos.create(PROJECT, files, { branch: 'main' });
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

/** A new site of the repository with the talk's blob in its store, and a way to sync it. */
async function talkSite() {
  const dir = await tempDir('pointer-sync');
  dirs.push(dir);
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/talk'], settings: SETTINGS }];
  const site = await makeSite({ dir, registry, sources });
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${SHA256}.mp3`, Buffer.from(MP3), 'audio/mpeg');
  const sync = async () => {
    const synced = await syncSource(site, 'docs', {
      registry,
      publishedPages: NO_PUBLISHED,
      minFreeBytes: 0,
      hostLedger: new HostLedger({ dir: null }),
      testSeams: { acquisition: forge.seam },
      acquisition: { idleMs: 5000 },
      dataExtensions: ['.mp3'],
      pointerBlobs: storeBlobs(store, false),
    });
    assert.equal(synced.status, 'selected', `${synced.code}: ${JSON.stringify(synced.diagnostics)}`);
    return snapshotFilesDir(site, 'docs', synced.snapshot);
  };
  return { sync };
}

async function bodyIn(files) {
  const built = await buildSite({ cwd: files, contentRoot: files, data: DATA });
  return built.pages[0].body;
}

test('the snapshot holds the committed pointer, not the real file beside it', async () => {
  const { sync } = await talkSite();
  const files = await sync();
  assert.deepEqual(await readdir(path.join(files, 'audio')), ['talk.mp3.ptr']);
  assert.deepEqual(await readFile(path.join(files, 'audio', 'talk.mp3.ptr')), POINTER);
});

test('a renamed pointer with the same bytes: the next sync selects a page with the new file name', async () => {
  const { sync } = await talkSite();
  assert.match(await bodyIn(await sync()), / data-file-name="talk\.mp3"/);
  await forge.repos.commit(PROJECT, {
    'content/talk/en.md': talkPage('speech.mp3'),
    'content/audio/talk.mp3': null,
    'content/audio/talk.mp3.ptr': null,
    'content/audio/speech.mp3.ptr': POINTER.toString('utf8'),
  });
  const files = await sync();
  assert.deepEqual(await readdir(path.join(files, 'audio')), ['speech.mp3.ptr']);
  assert.match(await bodyIn(files), / data-file-name="speech\.mp3"/);
});
