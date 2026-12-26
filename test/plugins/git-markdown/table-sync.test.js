// Table files from a Git source through the real engine (registry, coordinator sync, engine acquisition against the
// forge emulator): the CSV a collection names is downloaded (its extension joins the download filter), read through
// readTableFile and kept as a raw table, never as a snapshot file. A link in the repository is refused.
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotDir } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { installed, page, removeDir, tempDir } from './helpers.js';

const T = { timeout: 120_000 };
const PROJECT = 'acme/tables';
const SETTINGS = { repository: `https://github.com/${PROJECT}`, branch: 'demo', subfolder: 'content' };

let forge;
let registry;
const dirs = [];
before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  await forge.repos.create(
    PROJECT,
    {
      'content/about.md': page('about', 'About', 'Text.', { path: '/about' }),
      'content/linking.md': page('linking', 'Linking', '[Events](data/events.csv)', { path: '/about/linking' }),
      'content/data/events.csv': 'id,title\nqld-1859,Queensland\n',
      'content/data/unrelated.jsonl': `${'{"id":"x"}\n'.repeat(60_000)}`,
      'content/data/waiting.jsonl': `${'{"id":"w"}\n'.repeat(2_000)}`,
    },
    { branch: 'demo' },
  );
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

function code(from, source = 'docs') {
  const model = parseModel(
    'event',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: [{ name: 'id', type: 'string', public: true }] }),
  );
  const collection = parseCollection(
    'events',
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'event',
      from: { source, path: from },
      rows: { acknowledge: 'every row of events is public' },
    }),
  );
  return checkCollectionSite([model], [collection]);
}

async function newSite() {
  const dir = await tempDir('table-sync');
  dirs.push(dir);
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/about'], settings: SETTINGS }];
  return makeSite({ dir, registry, sources });
}

function options(configs, extra = {}) {
  return {
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: new HostLedger({ dir: null }),
    testSeams: { acquisition: forge.seam },
    acquisition: { idleMs: 5000 },
    collections: async () => configs,
    ...extra,
  };
}

async function sync(from) {
  const site = await newSite();
  const result = await syncSource(site, 'docs', options({ live: code(from), waiting: null }));
  return { site, result };
}

test('a CSV a collection names is read from the pinned commit and kept beside the snapshot', T, async () => {
  const { site, result } = await sync('data/events.csv');
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const manifest = await readManifest(site, 'docs', result.snapshot);
  const digest = manifest.tables['data/events.csv'];
  assert.match(digest, /^sha256:/);
  const dir = snapshotDir(site, 'docs', result.snapshot);
  assert.deepEqual(await readdir(path.join(dir, 'tables')), [`${digest.slice(7)}.json`]);
  assert.ok(!Object.keys(manifest.files).some((f) => f.endsWith('.csv')));
});

test('a table file the commit does not have fails the live sync', T, async () => {
  const { result } = await sync('data/missing.csv');
  assert.notEqual(result.status, 'selected');
  assert.ok(
    result.diagnostics.some((d) => d.code === 'COLLECTION_TABLE_MISSING'),
    JSON.stringify(result.diagnostics),
  );
});

test('only the live paths are downloaded; a waiting-only file is read apart and cannot fail live', T, async () => {
  const site = await newSite();
  const configs = { live: code('data/events.csv'), waiting: code('data/waiting.jsonl') };
  const limits = { maxDownloadBytes: 200_000 };
  const tableLimits = { maxBytes: 1_000, maxRows: 200_000, maxTableBytes: 20 * 1_048_576 };
  const result = await syncSource(site, 'docs', options(configs, { limits, tableLimits }));
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const warning = result.diagnostics.find((d) => d.severity === 'warning' && /waiting/.test(d.message));
  assert.ok(warning, JSON.stringify(result.diagnostics));
  assert.equal(result.acquisition.readable, 3, 'two pages and the live table; no unrelated or waiting-only blob');
  const manifest = await readManifest(site, 'docs', result.snapshot);
  assert.deepEqual(Object.keys(manifest.tables), ['data/events.csv']);
});

test('a waiting-only file that fits is read apart and kept beside the live one', T, async () => {
  const site = await newSite();
  const configs = { live: code('data/events.csv'), waiting: code('data/waiting.jsonl') };
  const result = await syncSource(site, 'docs', options(configs));
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const manifest = await readManifest(site, 'docs', result.snapshot);
  assert.deepEqual(Object.keys(manifest.tables).sort(), ['data/events.csv', 'data/waiting.jsonl']);
});

test('a page that links the input as a data file is refused, and the plugin never offers it', T, async () => {
  const site = await newSite();
  const configs = { live: code('data/events.csv'), waiting: null };
  const result = await syncSource(site, 'docs', options(configs, { dataExtensions: ['.csv'] }));
  assert.notEqual(result.status, 'selected');
  const codes = result.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('CONTENT_DATA_IS_COLLECTION_INPUT'), JSON.stringify(result.diagnostics));
  assert.ok(!codes.includes('SOURCE_MEDIA_INCOMPLETE'), 'the plugin offered nothing for it');
});

test('a scoped sync whose plan falls back reads the tables again, never the old ones', T, async () => {
  const site = await newSite();
  const configs = { live: code('data/events.csv'), waiting: null };
  const first = await syncSource(site, 'docs', options(configs, { incremental: true }));
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  // The last two tests of the file: the shared repository changes here.
  await forge.repos.commit(PROJECT, { 'content/data/events.csv': 'id,title\nqld-1859,Queensland\nnsw-1788,NSW\n' });
  const scope = { kind: 'items', nativeIds: ['about'] };
  // Another default dialect than the base was read with: its pages cannot be kept, so every item is read.
  const siteBlocks = async () => ({ pack: null, authoringDefault: 'blocks-v3' });
  const scoped = await syncSource(site, 'docs', options(configs, { scope, siteBlocks }));
  assert.equal(scoped.status, 'selected', JSON.stringify(scoped.diagnostics));
  assert.equal(scoped.scope?.fallback?.code, 'SCOPED_BASELINE_INCOMPATIBLE', 'the scope falls back');
  const before = await readManifest(site, 'docs', first.snapshot);
  const after = await readManifest(site, 'docs', scoped.snapshot);
  assert.notEqual(after.tables['data/events.csv'], before.tables['data/events.csv'], 'the table was read again');
});

test('a scoped sync after another commit reads its page only and keeps the tables of its base', T, async () => {
  const site = await newSite();
  const configs = { live: code('data/events.csv'), waiting: null };
  const first = await syncSource(site, 'docs', options(configs));
  await forge.repos.commit(PROJECT, { 'content/data/events.csv': 'id,title\nvic-1851,Victoria\n' });
  const scope = { kind: 'items', nativeIds: ['about'] };
  const scoped = await syncSource(site, 'docs', options(configs, { scope }));
  assert.equal(scoped.status, 'selected', JSON.stringify(scoped.diagnostics));
  assert.deepEqual([scoped.scope.fallback, scoped.scope.readRequested], [null, ['about']]);
  assert.deepEqual(scoped.scope.confirmed, ['linking'], 'the other page is kept by its fingerprint');
  const tableOf = async ({ snapshot }) => (await readManifest(site, 'docs', snapshot)).tables['data/events.csv'];
  assert.equal(await tableOf(scoped), await tableOf(first), 'a scoped sync reads no table');
  const synced = await syncSource(site, 'docs', options(configs));
  assert.deepEqual(synced.scope.read, [], 'no page changed');
  assert.notEqual(await tableOf(synced), await tableOf(first), 'a sync of the source reads the table again');
});
