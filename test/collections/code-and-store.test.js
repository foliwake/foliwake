// Models and collections in site code and collection versions in the store (structured-content.md §5.3, §5.5):
// capture and checks of a code release, the folders the origin never serves, the private store keys, the reading of
// a table file by the local plugin, and `collection check` on a working folder. The negative tests of §5.1 that
// apply to table files.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { assetKeyOf } from '@foliwake/origin/asset-urls';
import { projectFiles } from 'create-foliwake';
import { columnRequests, compilePattern, derive, parseCollection, parseModel, readTable } from '@foliwake/tabular-core';

import { inspectCollections } from '../../dist/collections/inspect.js';
import { readCollectionConfigs } from '../../dist/collections/code-configs.js';
import { readVersionRecord, versionKey, writeVersion } from '../../dist/collections/version-store.js';
import { checkDataReference } from '../../dist/content/data-reference.js';
import { dataSettingsOfExtensions } from '../../dist/files/kinds.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import { HTML_CONTRACT } from '../../dist/content/index.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { isCapturedInput } from '../../dist/publish/git.js';
import { readLocalTableFile } from '../../dist/sources/local-markdown/table-files.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { removeDir, tempDir } from '../sources/helpers.js';

const T = { timeout: 60_000 };
const dirs = [];
after(async () => Promise.all(dirs.map(removeDir)));

const MODEL = JSON.stringify({
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'label', type: 'string', required: true, public: true },
  ],
  display: { label: 'label' },
});
const COLLECTION = JSON.stringify({
  schema: 'foliwake-collection/1',
  model: 'term',
  from: { path: 'data/terms.json' },
  rows: { acknowledge: 'every row of terms is public' },
});
const TERMS = '[{"id":"sydney","label":"Sydney"},{"id":"perth","label":"Perth"}]';

function derived() {
  const model = parseModel('term', MODEL);
  const collection = parseCollection('terms', COLLECTION);
  const table = readTable(new TextEncoder().encode(TERMS), 'json', columnRequests(model, collection));
  return derive(table, model, collection);
}

test('models/<name>.json and collections/<name>.json are code inputs; nothing deeper, nothing else', T, () => {
  assert.ok(isCapturedInput('models/term.json'));
  assert.ok(isCapturedInput('collections/terms.json'));
  assert.ok(!isCapturedInput('models/sub/term.json'));
  assert.ok(!isCapturedInput('models/term.js'));
  assert.ok(!isCapturedInput('collections/.hidden.json'));
});

async function release(changes) {
  // projectFiles writes nothing: `target` only names the project in the generated files.
  const target = path.join(os.tmpdir(), 'foliwake-collections-fixture');
  const files = await projectFiles({ template: 'examples', target, siteId: null });
  const map = new Map(files.filter((f) => isCapturedInput(f.path)).map((f) => [f.path, f.bytes]));
  for (const [file, text] of Object.entries(changes)) map.set(file, Buffer.from(text));
  return buildCodeRelease({ inputs: map, htmlContract: HTML_CONTRACT });
}

test('a code release captures models and collections, and refuses them when they do not fit together', T, async () => {
  const ok = await release({ 'models/term.json': MODEL, 'collections/terms.json': COLLECTION });
  assert.equal(ok.problems, undefined, JSON.stringify(ok.problems));
  assert.ok(Object.hasOwn(ok.record.files, 'models/term.json'));
  const orphan = await release({ 'collections/terms.json': COLLECTION });
  assert.match(orphan.problems.join('\n'), /COLLECTION_CONFIG_INVALID: collections\/terms\.json \$\.model/);
  const escape = COLLECTION.replace('data/terms.json', '../other/terms.json');
  const bad = await release({ 'models/term.json': MODEL, 'collections/terms.json': escape });
  assert.match(bad.problems.join('\n'), /\$\.from\.path/, 'a path with ".." is refused (§5.1)');
});

test('the origin never serves models/ or collections/ of a code release', T, () => {
  const code = `/code/cd_${'a'.repeat(64)}`;
  assert.equal(assetKeyOf(`${code}/models/term.json`), null);
  assert.equal(assetKeyOf(`${code}/collections/terms.json`), null);
  assert.ok(assetKeyOf(`${code}/scripts/site.js`));
  assert.equal(assetKeyOf('/collections/v1/versions/cv_x.json'), null, 'no public route names a store key');
});

test("versions live under collections/v1/, create-only; another site's version ID answers missing", T, async () => {
  const store = createMemoryStore();
  const other = createMemoryStore();
  const { version } = derived();
  await writeVersion(store, derived());
  await writeVersion(store, derived());
  assert.deepEqual(await readVersionRecord(store, version.id), JSON.parse(JSON.stringify(version.record)));
  assert.equal(await readVersionRecord(other, version.id), null);
  assert.equal(await readVersionRecord(store, '../refs/live.json'), null);
  assert.ok(versionKey(version.id).startsWith('collections/v1/versions/'));
});

test('a hostile pattern cannot stall a table (linear-time matching, §5.1)', T, () => {
  const pattern = compilePattern('(a+)+$');
  const started = Date.now();
  assert.equal(pattern.matches(`${'a'.repeat(50_000)}!`), false);
  assert.ok(Date.now() - started < 2_000);
});

async function folderWithTable() {
  const dir = await tempDir('collections-local');
  dirs.push(dir);
  await mkdir(path.join(dir, 'content', 'data'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'data', 'terms.json'), TERMS);
  await writeFile(path.join(dir, 'outside.json'), TERMS);
  await symlink(path.join(dir, 'outside.json'), path.join(dir, 'content', 'data', 'link.json'));
  return dir;
}

test('the local plugin reads only named table files inside its folder: no "..", no links', T, async () => {
  const dir = await folderWithTable();
  const root = path.join(dir, 'content');
  const ask = (file, named = [file]) =>
    readLocalTableFile('content', root, { scanId: 's', path: file, maxBytes: 1000 }, named);
  assert.equal((await ask('data/terms.json')).kind, 'ready');
  assert.equal((await ask('../outside.json')).diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  assert.equal((await ask('data/terms.json', [])).diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  assert.equal((await ask('data/link.json')).diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.equal((await ask('data/none.json')).kind, 'missing');
  const small = await readLocalTableFile('content', root, { scanId: 's', path: 'data/terms.json', maxBytes: 10 }, [
    'data/terms.json',
  ]);
  assert.equal(small.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
});

test("collection check derives a working folder's tables; another site's source is refused by name", T, async () => {
  const dir = await folderWithTable();
  await mkdir(path.join(dir, 'models'));
  await mkdir(path.join(dir, 'collections'));
  await writeFile(path.join(dir, 'models', 'term.json'), MODEL);
  await writeFile(path.join(dir, 'collections', 'terms.json'), COLLECTION);
  const other = COLLECTION.replace('"from":{', '"from":{"source":"other",');
  await writeFile(path.join(dir, 'collections', 'others.json'), other.replace('terms is public', 'others is public'));
  const source = { id: 'content', plugin: 'local-markdown', settings: { root: path.join(dir, 'content') } };
  const site = { id: 's', codeRoot: dir, stateDir: path.join(dir, 'state'), sources: [source] };
  const inspection = await inspectCollections(site);
  assert.equal(inspection.enabled, false);
  const [others, terms] = inspection.collections;
  assert.equal(terms.problem, null, JSON.stringify(terms.problem));
  assert.equal(terms.from, 'folder');
  assert.equal(terms.derived.version.id, derived().version.id, 'the folder gives the version a sync would');
  assert.equal(others.problem.code, 'COLLECTION_SOURCE_UNKNOWN');
});

/** A store whose live code release lists no files (a valid record), and a preview whose code is waiting. */
async function storeWithCode({ liveRecord = true, waiting = null } = {}) {
  const store = createMemoryStore();
  const put = (key, value) => store.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
  const record = { schema: 'code-release/1', files: {} };
  const code = codeReleaseId(record);
  if (liveRecord) await put(`code-releases/${code}.json`, record);
  await put('site-releases/sr_live.json', { code_release: code });
  await put('refs/live.json', { site_release: 'sr_live' });
  if (waiting !== null) {
    await put('site-releases/sr_preview.json', { code_release: waiting, preview_update: 'migration' });
    await put('refs/preview.json', { site_release: 'sr_preview' });
  }
  return store;
}

test('live code that cannot be verified stops the sync; waiting code that cannot be read is a warning', T, async () => {
  assert.deepEqual(await readCollectionConfigs(await storeWithCode()), { live: null, waiting: null });
  await assert.rejects(readCollectionConfigs(await storeWithCode({ liveRecord: false })), /has no record/);
  const missing = `cd_${'b'.repeat(64)}`;
  const configs = await readCollectionConfigs(await storeWithCode({ waiting: missing }));
  assert.equal(configs.live, null);
  assert.equal(configs.waiting, null);
  assert.match(configs.problems[0], /code waiting in preview cannot be read/);
});

test('a data link to a reserved collection input is refused in a build', T, async () => {
  const dir = await folderWithTable();
  const root = path.join(dir, 'content');
  const settings = { ...dataSettingsOfExtensions(['.json']), reserved: ['data/terms.json'] };
  const input = { contentRoot: root, sourceFile: path.join(root, 'page.md'), reference: 'data/terms.json' };
  const refused = await checkDataReference({ ...input, settings });
  assert.equal(refused.code, 'CONTENT_DATA_IS_COLLECTION_INPUT');
  const open = await checkDataReference({ ...input, settings: dataSettingsOfExtensions(['.json']) });
  assert.equal(open.ok, true, 'without collections the same link is a data file as before');
});
