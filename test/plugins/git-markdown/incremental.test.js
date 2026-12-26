// Incremental syncs and pending edits of a plain Git source (no Drive art folder) through the real engine against the
// forge emulator. The revision of every item is the commit, which moves with every change in the repository: only a
// page's fingerprint (its Markdown, pictures and data files) tells whether that page changed. After each commit the
// pending check names exactly the pages it changed, a sync reads exactly those, and a full read gives the same
// snapshot (its ID is the digest of everything in it).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { storeBlobs } from '../../../dist/files/pointed.js';
import { pointerBytes } from '../../../dist/files/pointer.js';
import { dataSyncOptions } from '../../../dist/sites/file-settings.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { sourcePending } from '../../../dist/sources/pending.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest } from '../../../dist/sources/snapshots.js';
import { DATA } from '../../content/data-helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { BINARY, PNG, installed, makePng, page, removeDir, tempDir } from './helpers.js';

const T = { timeout: 120_000 };
const BRANCH = 'main';
const OTHER_PNG = makePng(6, 6, (x, y) => [x * 40, 90, y * 40]);
const NOTHING = { changed: 0, new: 0, removed: 0, unknown: 0 };

const geojson = (n) =>
  JSON.stringify({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { n }, geometry: { type: 'Point', coordinates: [24, 54.9] } }],
  });

const audio = (fill) => Buffer.from(`ID3${fill.repeat(3000)}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pointer = (bytes) =>
  pointerBytes({ sha256: sha256(bytes), bytes: bytes.length, type: 'audio/mpeg' }).toString('utf8');

const FILES = {
  'README.md': 'Outside the pages folder.\n',
  'content/apple.md': page('apple', 'Apple', '![Apple](images/apple.png)'),
  'content/pear.md': page('pear', 'Pear', '![Pear](images/pear.png)'),
  'content/plain.md': page('plain', 'Plain', 'Text only.'),
  'content/schools.md': page('schools', 'Schools', '[Schools](data/schools.geojson)'),
  'content/talk.md': page('talk', 'Talk', '[Listen](audio/talk.mp3)'),
  'content/images/apple.png': PNG,
  'content/images/pear.png': BINARY,
  'content/data/schools.geojson': geojson(1),
  'content/audio/talk.mp3.ptr': pointer(audio('x')),
};

let forge;
let registry;
let blobs;
const dirs = [];
const ledger = new HostLedger({ dir: null });

before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  const store = createMemoryStore();
  for (const bytes of [audio('x'), audio('y')]) {
    await store.putCreateOnly(`media/${sha256(bytes)}.mp3`, bytes, 'audio/mpeg');
  }
  blobs = storeBlobs(store, false);
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

const shared = () => ({
  registry,
  minFreeBytes: 0,
  hostLedger: ledger,
  testSeams: { acquisition: forge.seam },
  acquisition: { idleMs: 5000 },
});

/** A repository with `files` and a site that syncs its `content` folder. */
async function sourceOf(project, files) {
  await forge.repos.create(project, files, { branch: BRANCH });
  const dir = await tempDir('incremental');
  dirs.push(dir);
  const settings = { repository: `https://github.com/${project}`, branch: BRANCH, subfolder: 'content' };
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/'], settings }];
  const site = { ...makeSite({ dir, registry, sources }), data: DATA };
  const sync = async (extra = {}) => {
    const data = { ...dataSyncOptions(DATA), pointerBlobs: blobs };
    const result = await syncSource(site, 'docs', { ...shared(), publishedPages: NO_PUBLISHED, ...data, ...extra });
    assert.equal(result.accepted, true, `${result.code}: ${JSON.stringify(result.diagnostics)}`);
    return result;
  };
  const pending = async () => {
    const answer = await sourcePending(site, 'docs', { ...shared(), scratchDir: dir });
    assert.equal(answer.status, 'ok', `${answer.code}: ${answer.reason}`);
    return answer;
  };
  return { site, sync, pending, commit: (changes) => forge.repos.commit(project, changes) };
}

const CASES = [
  { name: 'a file outside the pages folder', commit: { 'query.yaml': 'a: 1\n' }, waiting: {}, read: [] },
  {
    name: 'files beside used ones that no page uses',
    commit: { 'content/images/unused.png': PNG, 'content/data/unused.geojson': geojson(9) },
    waiting: {},
    read: [],
  },
  {
    name: 'the text of a page',
    commit: { 'content/plain.md': page('plain', 'Plain', 'Edited.') },
    waiting: { plain: 'changed' },
    read: ['plain'],
  },
  {
    name: 'a picture',
    commit: { 'content/images/apple.png': OTHER_PNG },
    waiting: { apple: 'changed' },
    read: ['apple'],
  },
  {
    name: 'a data file',
    commit: { 'content/data/schools.geojson': geojson(2) },
    waiting: { schools: 'changed' },
    read: ['schools'],
  },
  {
    name: 'a pointer',
    commit: { 'content/audio/talk.mp3.ptr': pointer(audio('y')) },
    waiting: { talk: 'changed' },
    read: ['talk'],
  },
  {
    name: 'a renamed page',
    commit: { 'content/plain.md': null, 'content/moved.md': page('plain', 'Plain', 'Edited.') },
    waiting: { plain: 'changed' },
    read: ['plain'],
  },
  {
    name: 'a new page',
    commit: { 'content/plum.md': page('plum', 'Plum', 'New.') },
    waiting: { plum: 'new' },
    read: ['plum'],
  },
  { name: 'a removed page', commit: { 'content/pear.md': null }, waiting: { pear: 'removed' }, read: [] },
];

test('each commit: exactly its pages wait and are read, and a full read gives the same snapshot', T, async (t) => {
  const source = await sourceOf('acme/fruit', FILES);
  await source.sync();
  assert.deepEqual((await source.pending()).counts, NOTHING, 'right after a sync');
  for (const { name, commit, waiting, read } of CASES) {
    await t.test(name, async () => {
      await source.commit(commit);
      const { changes } = await source.pending();
      assert.deepEqual(Object.fromEntries(changes.map((c) => [c.nativeId, c.kind])), waiting);
      const synced = await source.sync();
      assert.equal(synced.scope.fallback, null);
      assert.deepEqual(
        synced.scope.read.map((r) => r.nativeId),
        read,
      );
      assert.deepEqual(synced.scope.confirmed, synced.scope.retained, 'a kept page is verified, as a read one');
      const manifest = await readManifest(source.site, 'docs', synced.snapshot);
      const revisions = new Set(manifest.items.map((item) => item.revision));
      assert.deepEqual([...revisions], [manifest.revision], 'every page is recorded at the pinned commit');
      const full = await source.sync({ incremental: false });
      assert.equal(full.scope.retained.length, 0, 'a full read keeps nothing');
      assert.equal(full.snapshot, synced.snapshot, 'the same snapshot as a full read');
      assert.deepEqual((await source.pending()).counts, NOTHING);
    });
  }
});

test('a page with a companion record has no fingerprint: unknown after another commit, and read', T, async () => {
  const record = { schema: 'data-companions/1', companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }] };
  const source = await sourceOf('acme/record', {
    'content/plain.md': FILES['content/plain.md'],
    'content/schools.md': FILES['content/schools.md'],
    'content/data/schools.geojson': geojson(1),
    'content/data/schools.geojson.companions.json': JSON.stringify(record),
    'content/data/schools.shp.zip': 'PK-zip-bytes',
  });
  await source.sync();
  await source.commit({ 'query.yaml': 'a: 1\n' });
  const { counts, changes } = await source.pending();
  assert.deepEqual(counts, { ...NOTHING, unknown: 1 });
  assert.equal(changes[0].nativeId, 'schools');
  const synced = await source.sync();
  assert.deepEqual(
    synced.scope.read.map((r) => r.nativeId),
    ['schools'],
  );
});
