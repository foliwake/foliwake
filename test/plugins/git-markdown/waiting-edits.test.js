// The check of waiting edits of a plain Git source (no Drive art folder) through the real engine against the forge
// emulator. The revision of every item is the commit, which moves with every change in the repository: a page's
// `editFingerprint` (its Markdown, pictures and data files) tells whether that page changed, and a collection's table
// is compared with the one the snapshot keeps. A sync uses none of it: it reads every page, as without them.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { storeBlobs } from '../../../dist/files/pointed.js';
import { pointerBytes } from '../../../dist/files/pointer.js';
import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { dataSyncOptions } from '../../../dist/sites/file-settings.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { sourcePending } from '../../../dist/sources/pending.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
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

const model = parseModel(
  'event',
  JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: [{ name: 'id', type: 'string', public: true }] }),
);

/** The live code of a site with one collection per table path. */
function codeOf(tables) {
  const collections = tables.map((path, i) => {
    const rows = { acknowledge: `every row of c${i} is public` };
    const from = { source: 'docs', path };
    return parseCollection(`c${i}`, JSON.stringify({ schema: 'foliwake-collection/1', model: 'event', from, rows }));
  });
  return { live: checkCollectionSite([model], collections), waiting: null };
}

/** A repository with `files` and a site that syncs its `content` folder; `tables`: what its live code reads. */
async function sourceOf(project, files, { tables = [], mappings } = {}) {
  await forge.repos.create(project, files, { branch: BRANCH });
  const dir = await tempDir('waiting');
  dirs.push(dir);
  let code = codeOf(tables);
  const siteOf = (repository) => {
    const settings = { repository: `https://github.com/${repository}`, branch: BRANCH, subfolder: 'content' };
    const source = { id: 'docs', plugin: 'git-markdown', owns: ['/'], settings, ...(mappings ? { mappings } : {}) };
    return { ...makeSite({ dir, registry, sources: [source] }), data: DATA };
  };
  const site = siteOf(project);
  const collections = async () => code;
  const sync = async (extra = {}) => {
    const data = { ...dataSyncOptions(DATA), pointerBlobs: blobs, collections };
    const result = await syncSource(site, 'docs', { ...shared(), publishedPages: NO_PUBLISHED, ...data, ...extra });
    assert.equal(result.accepted, true, `${result.code}: ${JSON.stringify(result.diagnostics)}`);
    return result;
  };
  const pending = async (at = site, extra = {}) => {
    const answer = await sourcePending(at, 'docs', { ...shared(), scratchDir: dir, collections, ...extra });
    assert.equal(answer.status, 'ok', `${answer.code}: ${answer.reason}`);
    return answer;
  };
  const commit = (changes) => forge.repos.commit(project, changes);
  return { site, siteOf, sync, pending, commit, read: (paths) => (code = codeOf(paths)) };
}

/** The waiting entries of an answer: a page by its ID, a table by its path. */
const waitingOf = ({ changes }) => Object.fromEntries(changes.map((c) => [c.table ? c.path : c.nativeId, c.kind]));

/** Commits one after another; `adds`: the entries each adds to what waits already. */
const COMMITS = [
  { name: 'a file outside the pages folder', commit: { 'query.yaml': 'a: 1\n' }, adds: {} },
  {
    name: 'files beside used ones that no page uses',
    commit: { 'content/images/unused.png': PNG, 'content/data/unused.geojson': geojson(9) },
    adds: {},
  },
  { name: 'a picture', commit: { 'content/images/apple.png': OTHER_PNG }, adds: { apple: 'changed' } },
  { name: 'a data file', commit: { 'content/data/schools.geojson': geojson(2) }, adds: { schools: 'changed' } },
  { name: 'a pointer', commit: { 'content/audio/talk.mp3.ptr': pointer(audio('y')) }, adds: { talk: 'changed' } },
  {
    name: 'a renamed page',
    commit: { 'content/plain.md': null, 'content/moved.md': FILES['content/plain.md'] },
    adds: { plain: 'changed' },
  },
  { name: 'a new page', commit: { 'content/plum.md': page('plum', 'Plum', 'New.') }, adds: { plum: 'new' } },
  { name: 'a removed page', commit: { 'content/pear.md': null }, adds: { pear: 'removed' } },
];

test('commit after commit without a sync: exactly the edited pages wait, until a sync takes them in', T, async (t) => {
  const source = await sourceOf('acme/fruit', FILES);
  await source.sync();
  assert.deepEqual((await source.pending()).counts, NOTHING, 'right after a sync');
  let waiting = {};
  for (const { name, commit, adds } of COMMITS) {
    await t.test(name, async () => {
      await source.commit(commit);
      waiting = { ...waiting, ...adds };
      assert.deepEqual(waitingOf(await source.pending()), waiting);
    });
  }
  await source.sync();
  assert.deepEqual((await source.pending()).counts, NOTHING);
  await source.commit({ 'content/moved.md': page('plain', 'Plain', 'Edited.') });
  assert.deepEqual(waitingOf(await source.pending()), { plain: 'changed' });
});

test('the recorded fingerprints make no sync keep a page', T, async () => {
  const source = await sourceOf('acme/reads', FILES);
  const scope = { kind: 'items', nativeIds: ['plain'] };
  const readsAll = async (what, extra) => {
    const { scope: report } = await source.sync(extra);
    assert.deepEqual([report.retained, report.read.length], [[], 5], what);
    assert.match(report.fallback.code, /^(INCREMENTAL_BASELINE_NO_FINGERPRINTS|SCOPED_UNSUPPORTED)$/, what);
  };
  await source.sync();
  await readsAll('the same commit');
  await readsAll('one page named, the same commit', { scope });
  await source.commit({ 'query.yaml': 'a: 1\n' });
  await readsAll('a commit that touches no page');
  await source.commit({ 'query.yaml': 'a: 2\n' });
  await readsAll('one page named, another commit', { scope });
});

test('a page with a companion record has no fingerprint: unknown after another commit', T, async () => {
  const record = { schema: 'data-companions/1', companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }] };
  const source = await sourceOf('acme/record', {
    'content/plain.md': FILES['content/plain.md'],
    'content/schools.md': FILES['content/schools.md'],
    'content/data/schools.geojson': geojson(1),
    'content/data/schools.geojson.companions.json': JSON.stringify(record),
    'content/data/schools.shp.zip': 'PK-zip-bytes',
  });
  await source.sync();
  assert.deepEqual((await source.pending()).counts, NOTHING, 'the same commit');
  await source.commit({ 'query.yaml': 'a: 1\n' });
  assert.deepEqual(waitingOf(await source.pending()), { schools: 'unknown' });
});

test('tables of collections are entries of their own, compared by what a sync would keep', T, async () => {
  const files = {
    'content/plain.md': FILES['content/plain.md'],
    'content/data/a.csv': 'id,note\none,x\n',
    'content/data/b.csv': 'id\none\n',
  };
  const source = await sourceOf('acme/tables-waiting', files, { tables: ['data/a.csv', 'data/b.csv'] });
  await source.sync();
  assert.deepEqual((await source.pending()).counts, NOTHING);
  await source.commit({ 'query.yaml': 'a: 1\n', 'content/data/a.csv': 'id,note\none,a column no collection reads\n' });
  assert.deepEqual((await source.pending()).counts, NOTHING, 'the rows a sync keeps are the same');
  await source.commit({ 'content/data/a.csv': 'id,note\ntwo,x\n' });
  const { counts, changes } = await source.pending();
  assert.deepEqual(counts, { ...NOTHING, changed: 1 });
  const entry = { nativeId: 'table:data/a.csv', pageId: null, path: 'data/a.csv', kind: 'changed' };
  assert.deepEqual(changes, [{ ...entry, modifiedAt: null, modifiedBy: null, table: true }]);
  await source.commit({ 'content/data/b.csv': null, 'content/data/c.csv': 'id\none\n' });
  source.read(['data/a.csv', 'data/b.csv', 'data/c.csv']);
  const all = { 'data/a.csv': 'changed', 'data/b.csv': 'removed', 'data/c.csv': 'new' };
  assert.deepEqual(waitingOf(await source.pending()), all);
  const unreadable = async () => {
    throw new Error('the store cannot be read');
  };
  const unknown = waitingOf(await source.pending(source.site, { collections: unreadable }));
  assert.deepEqual(unknown, { 'data/a.csv': 'unknown', 'data/b.csv': 'unknown' });
});

test('another repository with the same files: everything is unknown, never zero', T, async () => {
  const files = { ...FILES, 'content/data/a.csv': 'id\none\n' };
  const source = await sourceOf('acme/first', files, { tables: ['data/a.csv'] });
  await source.sync();
  await forge.repos.create('acme/second', files, { branch: BRANCH });
  const answer = await source.pending(source.siteOf('acme/second'));
  assert.deepEqual(answer.counts, { ...NOTHING, unknown: 6 });
  assert.equal(answer.code, 'SCOPED_BASELINE_INCOMPATIBLE');
  assert.match(answer.reason, /reads everything again/);
});
