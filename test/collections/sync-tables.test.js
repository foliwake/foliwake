// The tables of a source sync (docs/contracts/structured-content.md §5.5): table files read through the plugin,
// kept as raw tables beside the snapshot and never under files/ or media/, derived under the live code at once.
// The code waiting in preview is served from the same snapshot and never blocks the live selection.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel, TABLE_LIMITS } from '@foliwake/tabular-core';

import { syncSource } from '../../dist/sources/coordinator.js';
import { createPlugin as createLocalMarkdown } from '../../dist/sources/local-markdown/index.js';
import { readManifest, readSelection, snapshotDir } from '../../dist/sources/snapshots.js';
import {
  inlineRegistry,
  NO_PUBLISHED,
  installPlugins,
  makeFolder,
  makeSite,
  registryOf,
  removeDir,
  tempDir,
} from '../sources/helpers.js';

const T = { timeout: 60_000 };
const CSV = 'id,title,year,notes\nnsw-1788,New South Wales,1788,private\nqld-1859,Queensland,1859,x\n';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('collections-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

/** The models and collections of one code: `events` reads data/events.csv of the source `data`. */
function codeOf({ fields = ['id', 'title', 'year'], path: from = 'data/events.csv', extra = [] } = {}) {
  const types = { id: 'string', title: 'string', year: 'int', notes: 'string', colour: 'string' };
  const list = [...fields, ...extra].map((name) => ({ name, type: types[name] ?? 'string', public: true }));
  const model = parseModel('event', JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: list }));
  const collection = parseCollection(
    'events',
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'event',
      from: { source: 'data', path: from },
      rows: { acknowledge: 'every row of events is public' },
    }),
  );
  return checkCollectionSite([model], [collection]);
}

/** A site with two Markdown folders, so the source `data` syncs into a snapshot; `csv` is its events table. */
async function siteWith(csv = CSV) {
  const dir = await tempDir('collections-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await makeFolder(path.join(dir, 'data'), [{ file: 'about.md', id: 'about', pagePath: '/data/about', title: 'A' }]);
  await mkdir(path.join(dir, 'data', 'data'), { recursive: true });
  if (csv !== null) await writeFile(path.join(dir, 'data', 'data', 'events.csv'), csv);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'data', plugin: 'local-markdown', owns: ['/data'], settings: { root: './data' } },
  ];
  return makeSite({ dir, sources, registry });
}

async function sync(site, configs, extra = {}) {
  const written = [];
  const result = await syncSource(site, 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    collections: async () => configs,
    collectionVersions: async (derived) => void written.push(derived),
    ...extra,
  });
  return { result, written };
}

const warnings = (result) => result.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);
const errors = (result) => result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

async function keptTable(site) {
  const selection = await readSelection(site, 'data');
  const manifest = await readManifest(site, 'data', selection.snapshot);
  const dir = snapshotDir(site, 'data', selection.snapshot);
  const digest = manifest.tables['data/events.csv'];
  const table = JSON.parse(await readFile(path.join(dir, 'tables', `${digest.slice(7)}.json`), 'utf8'));
  return { manifest, dir, table };
}

test('a live table is kept beside the snapshot, never among its files, and derived at once', T, async () => {
  const site = await siteWith();
  const { result, written } = await sync(site, { live: codeOf(), waiting: null });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const { manifest, dir, table } = await keptTable(site);
  assert.deepEqual(table.columns, ['id', 'title', 'year'], 'the unmapped column "notes" is not kept');
  assert.ok(!JSON.stringify(table).includes('private'));
  assert.ok(!Object.keys(manifest.files).some((f) => f.endsWith('.csv')), 'a table file is no snapshot file');
  assert.ok(!(await readdir(path.join(dir, 'files'), { recursive: true })).some((f) => f.endsWith('.csv')));
  assert.equal(written.length, 1);
  assert.equal(written[0].version.record.count, 2);
});

test('a site without collections syncs exactly as before: no tables in the manifest', T, async () => {
  const site = await siteWith();
  const { result } = await sync(site, null);
  assert.equal(result.status, 'selected');
  const selection = await readSelection(site, 'data');
  assert.equal((await readManifest(site, 'data', selection.snapshot)).tables, undefined);
});

test('live and waiting code are served from one snapshot: one read with the union of their columns', T, async () => {
  const site = await siteWith();
  const { result, written } = await sync(site, { live: codeOf(), waiting: codeOf({ extra: ['notes'] }) });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const { table } = await keptTable(site);
  assert.deepEqual(table.columns, ['id', 'title', 'year', 'notes']);
  assert.equal(written.length, 2, 'a version under each code');
  assert.notEqual(written[0].version.id, written[1].version.id);
});

test('waiting code maps a missing header: live is selected, the waiting failure is a warning', T, async () => {
  const site = await siteWith();
  const { result, written } = await sync(site, { live: codeOf(), waiting: codeOf({ extra: ['colour'] }) });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(warnings(result).includes('COLLECTION_HEADER'), JSON.stringify(result.diagnostics));
  assert.match(result.diagnostics.find((d) => d.code === 'COLLECTION_HEADER').message, /code waiting in preview/);
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'year'], 'read with the live columns alone');
  assert.equal(written.length, 1);
});

test(
  'two projections pass a size limit only together: live is selected, the waiting failure is a warning',
  T,
  async () => {
    // Live reads id and title, waiting reads id and notes: each fits alone, the union does not.
    const site = await siteWith(`id,title,notes\n${'a'.repeat(30)},${'t'.repeat(40)},${'n'.repeat(40)}\n`);
    const configs = { live: codeOf({ fields: ['id', 'title'] }), waiting: codeOf({ fields: ['id', 'notes'] }) };
    const alone = JSON.stringify(['id', 'title']).length + 2 * (40 + 30) + 60;
    const tableLimits = { ...TABLE_LIMITS, maxTableBytes: alone + 20 };
    const { result, written } = await sync(site, configs, { tableLimits });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.ok(warnings(result).includes('COLLECTION_TOO_LARGE'), JSON.stringify(result.diagnostics));
    assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title']);
    assert.deepEqual(
      written.map((w) => w.version.record.collection),
      ['events'],
      'only the live version',
    );
  },
);

test('waiting code names a missing file: skipped, live selected', T, async () => {
  const site = await siteWith();
  const { result } = await sync(site, { live: codeOf(), waiting: codeOf({ path: 'data/gone.csv' }) });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(warnings(result).includes('COLLECTION_TABLE_MISSING'));
});

test('live code decides: a missing file, a bad row or a missing header fails the sync', T, async () => {
  const missing = await sync(await siteWith(null), { live: codeOf(), waiting: null });
  assert.notEqual(missing.result.status, 'selected');
  assert.ok(errors(missing.result).includes('COLLECTION_TABLE_MISSING'), JSON.stringify(missing.result.diagnostics));
  const bad = await sync(await siteWith('id,title,year\na,T,soon\n'), { live: codeOf(), waiting: null });
  assert.notEqual(bad.result.status, 'selected');
  const row = bad.result.diagnostics.find((d) => d.code === 'ROW_INVALID');
  assert.match(row.message, /row 2, column "year"/);
  assert.ok(!row.message.includes('soon'), 'no cell value in a report');
  const header = await sync(await siteWith('id,title\na,T\n'), { live: codeOf(), waiting: null });
  assert.ok(errors(header.result).includes('COLLECTION_HEADER'));
});

/** Replaces the source's selection as another job's selection would, at a newer sequence. */
async function selectedMeanwhile(site) {
  const file = path.join(site.stateDir, 'sources', 'data', 'selected.json');
  const selection = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...selection, sequence: selection.sequence + 100 }));
}

test('a late job loses: a newer selection made while it ran is kept, with its tables', T, async () => {
  const site = await siteWith();
  await sync(site, { live: codeOf(), waiting: null });
  const before = await readSelection(site, 'data');
  await writeFile(path.join(site.stateDir, '..', 'data', 'data', 'events.csv'), 'id,title,year\nx,X,1900\n');
  const hooks = { beforeSelect: () => selectedMeanwhile(site) };
  const { result } = await sync(site, { live: codeOf(), waiting: null }, { hooks, incremental: false });
  assert.notEqual(result.status, 'selected', JSON.stringify(result));
  assert.equal(result.code, 'SOURCE_SUPERSEDED');
  const after = await readSelection(site, 'data');
  assert.equal(after.snapshot, before.snapshot, 'the newer selection stays');
});

test('waiting versions that cannot be stored are a warning; a live one fails the sync', T, async () => {
  const site = await siteWith();
  const configs = { live: codeOf(), waiting: codeOf({ extra: ['notes'] }) };
  const isWaiting = (derived) => derived.version.blobs.rules.model.fields.some((f) => f.name === 'notes');
  const waitingFails = async (derived) => {
    if (isWaiting(derived)) throw new Error('the store refused');
  };
  const ok = await syncSource(site, 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    collections: async () => configs,
    collectionVersions: waitingFails,
  });
  assert.equal(ok.status, 'selected', JSON.stringify(ok.diagnostics));
  assert.ok(warnings(ok).includes('COLLECTION_VERSION_UNWRITTEN'));
  const failing = await syncSource(await siteWith(), 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    collections: async () => configs,
    collectionVersions: async () => {
      throw new Error('the store refused');
    },
  });
  assert.notEqual(failing.status, 'selected');
});

/** A site whose page links the events table as a data file. */
async function linkingSite() {
  const site = await siteWith();
  const page = '---\nid: about\npath: /data/about\ntitle: A\n---\n\n# A\n\n[Events](data/events.csv)\n';
  await writeFile(path.join(site.stateDir, '..', 'data', 'about.md'), page);
  return site;
}

test('a page that links a collection input as a data file is refused; its bytes reach no snapshot', T, async () => {
  const site = await linkingSite();
  const { result } = await sync(site, { live: codeOf(), waiting: null }, { dataExtensions: ['.csv'] });
  assert.notEqual(result.status, 'selected');
  assert.ok(
    result.diagnostics.some((d) => d.code === 'CONTENT_DATA_IS_COLLECTION_INPUT'),
    JSON.stringify(result.diagnostics),
  );
  const snapshots = path.join(site.stateDir, 'sources', 'data');
  const files = await readdir(snapshots, { recursive: true }).catch(() => []);
  assert.ok(!files.some((f) => f.endsWith('events.csv')), 'no copy of the input anywhere in the source state');
  const plain = await sync(await linkingSite(), null, { dataExtensions: ['.csv'] });
  assert.ok(plain.result.status === 'selected', 'a site without collections may link the same file as before');
});

test('a collection that names another source is not read by this one', T, async () => {
  const site = await siteWith();
  const other = codeOf();
  other.collections.get('events').from.source = 'elsewhere';
  const { result, written } = await sync(site, { live: other, waiting: null });
  assert.equal(result.status, 'selected');
  assert.equal(written.length, 0);
  const selection = await readSelection(site, 'data');
  assert.equal((await readManifest(site, 'data', selection.snapshot)).tables, undefined);
});

/** local-markdown under another id, whose readTableFile throws for one path (a plugin failure). */
function throwingFor(failing) {
  const local = createLocalMarkdown();
  const descriptor = { ...local.descriptor, id: 'throwing-markdown' };
  return {
    descriptor,
    validateConfig: (settings) => local.validateConfig(settings),
    async create(settings, ctx) {
      const session = await local.create(settings, ctx);
      const readTableFile = (request, op) => {
        if (request.path === failing) throw new Error('the upstream answered nonsense');
        return session.readTableFile(request, op);
      };
      return Object.assign(Object.create(session), { readTableFile, close: () => session.close() });
    },
  };
}

test('a plugin that throws while reading a waiting-only table is a warning; for a live table it fails', T, async () => {
  const plugin = throwingFor('data/waiting.csv');
  const inline = inlineRegistry(plugin);
  const site = await siteWith();
  await writeFile(path.join(site.stateDir, '..', 'data', 'data', 'waiting.csv'), 'id\nw\n');
  const throwing = { ...site.sources[1], plugin: 'throwing-markdown' };
  const wrapped = { ...site, sources: [site.sources[0], throwing] };
  const configs = { live: codeOf(), waiting: codeOf({ fields: ['id'], path: 'data/waiting.csv' }) };
  const options = { registry: inline, publishedPages: NO_PUBLISHED, collections: async () => configs };
  const ok = await syncSource(wrapped, 'data', options);
  assert.equal(ok.status, 'selected', JSON.stringify(ok.diagnostics));
  assert.ok(ok.diagnostics.some((d) => d.severity === 'warning' && /waiting/.test(d.message)));
  const liveConfigs = { live: codeOf({ fields: ['id'], path: 'data/waiting.csv' }), waiting: null };
  const failed = await syncSource(wrapped, 'data', { ...options, collections: async () => liveConfigs });
  assert.notEqual(failed.status, 'selected');
});

test('raw tables count against the snapshot budget: over it, a live table fails the sync', T, async () => {
  const big = `id,title,year\n${Array.from({ length: 400 }, (_, i) => `k${i},${'t'.repeat(40)},1900`).join('\n')}\n`;
  const fits = await sync(await siteWith(big), { live: codeOf(), waiting: null });
  assert.equal(fits.result.status, 'selected', JSON.stringify(fits.result.diagnostics));
  const { result } = await sync(await siteWith(big), { live: codeOf(), waiting: null }, { maxSnapshotBytes: 8_000 });
  assert.notEqual(result.status, 'selected');
  assert.ok(errors(result).includes('SOURCE_LIMIT_EXCEEDED'), JSON.stringify(result.diagnostics));
});
