// Zero change for sites without the `files` setting: the loader resolves the same site (no `data` key), every
// source keeps its configuration digest byte for byte, the bundled plugin keeps its normalization version and
// readPage sees no data extensions. With the setting, the digest changes (pages are read again). `data` is the old
// name of `files` (an alias whose `allow` lists extensions).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { resolveSources } from '../../dist/sources/config.js';
import { LOCAL_MARKDOWN_NORMALIZATION } from '../../dist/sources/local-markdown/index.js';
import { liveSyncInputs } from '../../dist/operations/site-content.js';
import { sessionContext } from '../../dist/sources/session-context.js';
import { dataDownloadExtensions, dataLimitOf } from '../../dist/sources/plugin-helpers.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-no-data-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SOURCES = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../a-content' } }];
const site = (overrides = {}) => ({
  id: 'a',
  code: { root: '../a-frontend', repository: null },
  sources: SOURCES,
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' },
  stateDir: './.foliwake/a',
  liveHosts: ['a.localhost'],
  previewBaseHost: 'preview.a.localhost',
  ...overrides,
});

async function load(entry) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify({ version: 1, sites: [entry] }));
  return selectSite(await loadProjectConfig({ file, env: {} }), 'a');
}

test('a site without `files`: no data key, the plain digest, local-markdown/1, no data extensions', async () => {
  const resolved = await load(site());
  assert.equal('data' in resolved, false);
  const plain = resolveSources(SOURCES, { configDir: dir });
  assert.equal(resolved.sources[0].configDigest, plain.sources[0].configDigest);
  assert.equal(LOCAL_MARKDOWN_NORMALIZATION, 'local-markdown/1');
  assert.equal('dataExtensions' in liveSyncInputs({ ...resolved, store: {} }), false);
});

test('a site with `files`: resolved settings, data extensions for readPage, a new source digest', async () => {
  const resolved = await load(site({ files: { allow: ['text'] } }));
  const { allow, maxReleaseBytes, limits, settingName } = resolved.data;
  assert.deepEqual({ allow, maxReleaseBytes }, { allow: ['.csv', '.json', '.txt'], maxReleaseBytes: 50 * 1024 * 1024 });
  assert.equal(settingName, 'files');
  assert.deepEqual(limits.audio, { maxBytes: 20 * 1024 * 1024, siteMaxBytes: null, ceilingBytes: 200 * 1024 * 1024 });
  const limitOf = (maxBytes) => ({ files: { allow: ['text'], limits: { audio: { maxBytes } } } });
  const limited = await load(site(limitOf(1024)));
  const digest = (loaded) => loaded.sources[0].configDigest;
  assert.notEqual(digest(limited), digest(resolved), 'a changed limit: a sync under the old one is not selected');
  const asDefault = await load(site(limitOf(20 * 1024 * 1024)));
  assert.equal(digest(asDefault), digest(resolved), 'a limit equal to the default keeps the digest');
  const plain = resolveSources(SOURCES, { configDir: dir });
  assert.notEqual(resolved.sources[0].configDigest, plain.sources[0].configDigest);
  const extensions = ['.csv', '.geojson', '.json', '.mp3', '.txt'];
  assert.deepEqual(liveSyncInputs({ ...resolved, store: {} }).dataExtensions, extensions);
  const other = await load(site({ files: {} }));
  assert.notEqual(
    other.sources[0].configDigest,
    resolved.sources[0].configDigest,
    'another allow list: another digest',
  );
});

test('the alias `data`: `allow` lists extensions, resolved exactly; never both keys', async () => {
  const resolved = await load(site({ data: { allow: ['.csv'] } }));
  const { allow, maxReleaseBytes, settingName } = resolved.data;
  assert.deepEqual(
    { allow, maxReleaseBytes, settingName },
    { allow: ['.csv'], maxReleaseBytes: 50 * 1024 * 1024, settingName: 'data' },
  );
  assert.deepEqual(liveSyncInputs({ ...resolved, store: {} }).dataExtensions, ['.csv', '.geojson', '.mp3']);
  const both = await load(site({ files: {}, data: {} })).then(
    () => null,
    (e) => e,
  );
  assert.ok(both instanceof ConfigError);
  assert.match(both.problems.join('\n'), /set "files" or its old name "data", not both/);
});

test('the loader refuses a bad `files` or `data` setting with a plain message', async () => {
  for (const [key, value, pattern] of [
    ['files', true, /"files" must be an object/],
    ['files', null, /"files" must be an object/],
    ['files', { allow: ['html'] }, /"files.allow" cannot name "html"; it takes only: text/],
    ['files', { allow: ['.csv'] }, /"files.allow" cannot name "\.csv"; it takes only: text/],
    ['files', { maxReleaseBytes: 0 }, /"files.maxReleaseBytes" must be a whole number of bytes/],
    ['files', { limit: 1 }, /unknown key "files.limit"/],
    ['data', true, /"data" must be an object/],
    ['data', { allow: ['.html'] }, /"data.allow" cannot name "\.html"; it takes only: \.csv, \.json, \.txt/],
  ]) {
    const error = await load(site({ [key]: value })).then(
      () => null,
      (e) => e,
    );
    assert.ok(error instanceof ConfigError, `${JSON.stringify(value)}: ${error}`);
    assert.match(error.problems.join('\n'), pattern);
  }
});

// What create() of a source plugin sees (SessionContext `dataExtensions`, used by git-markdown's download filter).
const contextOf = (extra) =>
  sessionContext({
    sourceId: 'docs',
    credentials: {},
    credentialNames: [],
    httpsPorts: [],
    logger: { info() {}, warn() {} },
    secrets: { register() {}, leaks: () => false },
    creating: () => true,
    repository: { get: () => null, set() {} },
    itemCache: null,
    ...extra,
  });

test('the session context names data extensions only on a site with data; nothing to download without', () => {
  assert.equal('dataExtensions' in contextOf({}), false);
  assert.equal('dataExtensions' in contextOf({ dataExtensions: undefined }), false);
  const extensions = ['.csv', '.geojson', '.mp3'];
  const context = contextOf({ dataExtensions: extensions });
  assert.deepEqual(context.dataExtensions, extensions);
  assert.ok(Object.isFrozen(context.dataExtensions));
  assert.deepEqual(dataDownloadExtensions(undefined), []);
  assert.deepEqual(dataDownloadExtensions(extensions), ['.csv', '.geojson', '.json', '.mp3', '.ptr', '.zip']);
});

test('dataLimitOf: the class limit (a data file: its kind ceiling) below the job limit, else the job limit', () => {
  const mb = 1024 * 1024;
  assert.deepEqual(dataLimitOf('data/a.geojson', 20 * mb), { code: 'SOURCE_LIMIT_EXCEEDED', bytes: 20 * mb });
  assert.deepEqual(dataLimitOf('data/a.geojson', 100 * mb), { code: 'CONTENT_DATA_TOO_LARGE', bytes: 50 * mb });
  assert.deepEqual(dataLimitOf('data/a.mp3', 10 * mb), { code: 'SOURCE_LIMIT_EXCEEDED', bytes: 10 * mb });
  const record = { code: 'CONTENT_DATA_TOO_LARGE', bytes: 64 * 1024 };
  assert.deepEqual(dataLimitOf('data/a.geojson.companions.json', 20 * mb), record);
  assert.deepEqual(dataLimitOf('data/a.png', 10 * mb), { code: 'SOURCE_LIMIT_EXCEEDED', bytes: 10 * mb });
});
