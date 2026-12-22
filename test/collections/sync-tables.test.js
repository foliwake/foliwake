// The tables of a source sync (docs/contracts/structured-content.md §5.5): table files read through the plugin,
// kept as raw tables beside the snapshot and never under files/ or media/, derived under the live code at once.
// The code waiting in preview is served from the same snapshot and never blocks the live selection.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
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
/**
 * A scratch disk budget for tests that set a small snapshot budget: the disk budget defaults to the snapshot budget,
 * and scratch folders take whole blocks (4 KiB each on Linux), so it is set apart from what the test measures.
 */
const DISK = { maxDiskBytes: 64 * 1_048_576 };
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

test(
  "a migration sync's prepared code is read as waiting code is: with the union, and it never blocks",
  T,
  async () => {
    const site = await siteWith();
    const prepared = codeOf({ extra: ['notes'] });
    const { result, written } = await sync(site, { live: codeOf(), waiting: null, prepared });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'year', 'notes']);
    assert.equal(written.length, 2, 'a version under each code');
    const both = {
      live: codeOf(),
      waiting: codeOf({ extra: ['colour'] }),
      prepared: codeOf({ path: 'data/gone.csv' }),
    };
    const failed = await sync(site, both);
    assert.equal(failed.result.status, 'selected', JSON.stringify(failed.result.diagnostics));
    const message = (code) => failed.result.diagnostics.find((d) => d.code === code)?.message ?? '';
    assert.match(message('COLLECTION_HEADER'), /^the code waiting in preview: /);
    assert.match(message('COLLECTION_TABLE_MISSING'), /^the prepared code of the migration: /);
    assert.deepEqual(errors(failed.result), []);
    const broken = await sync(site, { live: codeOf(), waiting: null, preparedProblems: ['its collections cannot be'] });
    assert.equal(broken.result.status, 'selected');
    assert.match(broken.result.diagnostics[0].message, /^the prepared code of the migration: its collections/);
  },
);

const COLOURED =
  'id,title,year,notes,colour\nnsw-1788,New South Wales,1788,private,red\nqld-1859,Queensland,1859,x,blue\n';
const roleOf = (diagnostic) =>
  /^the (code waiting in preview|prepared code of the migration): /.exec(diagnostic.message)?.[1];

test('one path read by live, waiting and prepared code: one union of the three, a version under each', T, async () => {
  const site = await siteWith(COLOURED);
  const configs = { live: codeOf(), waiting: codeOf({ extra: ['notes'] }), prepared: codeOf({ extra: ['colour'] }) };
  const { result, written } = await sync(site, configs);
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'year', 'notes', 'colour']);
  assert.equal(new Set(written.map((w) => w.version.id)).size, 3, 'a version under each code');
});

test('a union of three that fails keeps the live columns and warns both other codes', T, async () => {
  const site = await siteWith();
  const configs = { live: codeOf(), waiting: codeOf({ extra: ['notes'] }), prepared: codeOf({ extra: ['colour'] }) };
  const { result, written } = await sync(site, configs);
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(errors(result), []);
  const headers = result.diagnostics.filter((d) => d.code === 'COLLECTION_HEADER');
  assert.deepEqual(headers.map(roleOf).sort(), ['code waiting in preview', 'prepared code of the migration']);
  assert.ok(
    headers.every((d) => /read with the live columns alone/.test(d.message)),
    JSON.stringify(headers),
  );
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'year']);
  assert.equal(written.length, 1, 'only the live version');
});

test('a waiting and prepared union that live code does not read keeps no table when it fails', T, async () => {
  const site = await siteWith();
  const configs = { live: null, waiting: codeOf({ extra: ['notes'] }), prepared: codeOf({ extra: ['colour'] }) };
  const { result, written } = await sync(site, configs);
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(errors(result), []);
  const headers = result.diagnostics.filter((d) => d.code === 'COLLECTION_HEADER');
  assert.deepEqual(headers.map(roleOf).sort(), ['code waiting in preview', 'prepared code of the migration']);
  const selection = await readSelection(site, 'data');
  const tables = (await readManifest(site, 'data', selection.snapshot)).tables ?? {};
  assert.equal(tables['data/events.csv'], undefined, 'no table for either code');
  assert.deepEqual(written, []);
});

test("a prepared-only table over the snapshot budget is a warning; live code's tables stay selected", T, async () => {
  const live = codeOf({ fields: ['id', 'title'] });
  const prepared = codeOf({ fields: ['id', 'name'], path: 'data/places.csv' });
  const liveSite = await twoTableSite();
  assert.equal((await sync(liveSite, { live, waiting: null })).result.status, 'selected');
  const maxSnapshotBytes = (await snapshotBytes(liveSite)).total + 50;
  const site = await twoTableSite();
  const { result } = await sync(site, { live, waiting: null, prepared }, { maxSnapshotBytes, limits: DISK });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(errors(result), []);
  const limit = result.diagnostics.find((d) => d.code === 'SOURCE_LIMIT_EXCEEDED');
  assert.equal(roleOf(limit ?? { message: '' }), 'prepared code of the migration', JSON.stringify(result.diagnostics));
  const { tables } = await snapshotBytes(site);
  assert.deepEqual(Object.keys(tables), ['data/events.csv'], 'the live table only');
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
  const small = { maxSnapshotBytes: 8_000, limits: DISK };
  const { result } = await sync(await siteWith(big), { live: codeOf(), waiting: null }, small);
  assert.notEqual(result.status, 'selected');
  const limit = result.diagnostics.find((d) => d.code === 'SOURCE_LIMIT_EXCEEDED' && d.severity === 'error');
  assert.match(limit?.message ?? '', /raw table does not fit the snapshot/, JSON.stringify(result.diagnostics));
});

/** Live code with `events` (id, title) and `places` (id, name); waiting code adds `notes` to events. */
function twoCollections(eventFields) {
  const field = (name) => ({ name, type: 'string', public: true });
  const event = parseModel(
    'event',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: eventFields.map(field) }),
  );
  const place = parseModel(
    'place',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: ['id', 'name'].map(field) }),
  );
  const collection = (name, model, file) =>
    parseCollection(
      name,
      JSON.stringify({
        schema: 'foliwake-collection/1',
        model,
        from: { source: 'data', path: file },
        rows: { acknowledge: `every row of ${name} is public` },
      }),
    );
  return checkCollectionSite(
    [event, place],
    [collection('events', 'event', 'data/events.csv'), collection('places', 'place', 'data/places.csv')],
  );
}

/** Bytes of the files and tables of the selected snapshot of `data`. */
async function snapshotBytes(site) {
  const selection = await readSelection(site, 'data');
  const dir = snapshotDir(site, 'data', selection.snapshot);
  const files = await readdir(path.join(dir, 'files'), { recursive: true, withFileTypes: true });
  const tables = await readdir(path.join(dir, 'tables'), { withFileTypes: true });
  const sizeOf = async (entry) => (await stat(path.join(entry.parentPath, entry.name))).size;
  let total = 0;
  for (const entry of [...files, ...tables].filter((e) => e.isFile())) total += await sizeOf(entry);
  return { total, tables: (await readManifest(site, 'data', selection.snapshot)).tables };
}

const wideRow = (i) => `k${i},${'t'.repeat(10)},${'n'.repeat(60)}`;
const WIDE = `id,title,notes\n${Array.from({ length: 20 }, (_, i) => wideRow(i)).join('\n')}\n`;
const PLACES = `id,name\n${Array.from({ length: 20 }, (_, i) => `p${i},${'n'.repeat(20)}`).join('\n')}\n`;

async function twoTableSite(events = WIDE) {
  const site = await siteWith(events);
  await writeFile(path.join(site.stateDir, '..', 'data', 'data', 'places.csv'), PLACES);
  return site;
}

test('waiting columns never take the room of a live table: a union is kept only when it fits', T, async () => {
  const live = twoCollections(['id', 'title']);
  const both = { live, waiting: twoCollections(['id', 'title', 'notes']) };
  // Measured: the snapshot with both live tables, and with the union of events instead.
  const liveSite = await twoTableSite();
  assert.equal((await sync(liveSite, { live, waiting: null })).result.status, 'selected');
  const liveBytes = (await snapshotBytes(liveSite)).total;
  const unionSite = await twoTableSite();
  assert.equal((await sync(unionSite, both)).result.status, 'selected');
  const unionBytes = (await snapshotBytes(unionSite)).total;
  assert.ok(unionBytes > liveBytes + 100, `${unionBytes} vs ${liveBytes}`);

  // Between the two: every live table fits, the union does not. Before, the union of events (read first) took
  // the room and places, a live table read after it, failed the sync.
  const site = await twoTableSite();
  const maxSnapshotBytes = liveBytes + 50;
  const { result, written } = await sync(site, both, { maxSnapshotBytes, limits: DISK });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const warning = result.diagnostics.find((d) => d.severity === 'warning' && d.code === 'SOURCE_LIMIT_EXCEEDED');
  assert.match(warning?.message ?? '', /waiting in preview.*live columns alone/, JSON.stringify(result.diagnostics));
  const kept = await snapshotBytes(site);
  assert.ok(kept.total <= maxSnapshotBytes);
  assert.deepEqual(Object.keys(kept.tables).sort(), ['data/events.csv', 'data/places.csv']);
  const withNotes = written.filter((w) => w.version.blobs.rules.model.fields.some((f) => f.name === 'notes'));
  assert.equal(withNotes.length, 0, 'no version of the waiting events: its columns were not kept');

  // Immediate overflow: one shared table, its union over the room left, its live columns within it.
  const single = await siteWith(WIDE);
  const one = { live: codeOf({ fields: ['id', 'title'] }), waiting: codeOf({ fields: ['id', 'title', 'notes'] }) };
  const alone = await siteWith(WIDE);
  await sync(alone, { live: one.live, waiting: null });
  const oneBytes = (await snapshotBytes(alone)).total;
  const overflow = await sync(single, one, { maxSnapshotBytes: oneBytes + 50, limits: DISK });
  assert.equal(overflow.result.status, 'selected', JSON.stringify(overflow.result.diagnostics));
  assert.ok(warnings(overflow.result).includes('SOURCE_LIMIT_EXCEEDED'));
  assert.deepEqual((await keptTable(single)).table.columns, ['id', 'title']);
});

/** Five tables of the live code, each shared with waiting code that adds `notes`. */
async function fiveSharedTables() {
  const site = await siteWith(WIDE);
  const names = ['events', 'one', 'two', 'three', 'four'];
  for (const name of names.slice(1)) {
    await writeFile(path.join(site.stateDir, '..', 'data', 'data', `${name}.csv`), WIDE);
  }
  const code = (fields) => {
    const field = (name) => ({ name, type: 'string', public: true });
    const model = parseModel(
      'row',
      JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: fields.map(field) }),
    );
    const collections = names.map((name) =>
      parseCollection(
        name,
        JSON.stringify({
          schema: 'foliwake-collection/1',
          model: 'row',
          from: { source: 'data', path: `data/${name}.csv` },
          rows: { acknowledge: `every row of ${name} is public` },
        }),
      ),
    );
    return checkCollectionSite([model], collections);
  };
  return { site, configs: { live: code(['id', 'title']), waiting: code(['id', 'title', 'notes']) } };
}

test('peak retention is bounded: one parsed table is held at a time, whatever the number of tables', T, async () => {
  const { site, configs } = await fiveSharedTables();
  let peak = 0;
  let samples = 0;
  const tableSeams = {
    held: (count) => {
      samples += 1;
      peak = Math.max(peak, count);
    },
  };
  const { result, written } = await sync(site, configs, { tableSeams });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(samples >= 20, `${samples} samples: every table was serialized and derived`);
  assert.equal(peak, 1, 'never two parsed tables at once');
  assert.equal(written.length, 10, 'a version per collection and code');
  const staged = await readdir(path.join(site.stateDir, 'sources', 'data'), { recursive: true });
  assert.ok(!staged.some((f) => f.includes('tables-staged')), 'the staging folder left nothing behind');
});

test('a union that cannot be written keeps the live table, with a warning; cancellation still stops', T, async () => {
  const one = { live: codeOf({ fields: ['id', 'title'] }), waiting: codeOf({ fields: ['id', 'title', 'notes'] }) };
  const site = await siteWith(WIDE);
  const failing = { beforePromote: () => Promise.reject(new Error('the disk said no')) };
  const { result, written } = await sync(site, one, { tableSeams: failing });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(warnings(result).includes('COLLECTION_TABLE_UNWRITTEN'), JSON.stringify(result.diagnostics));
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title']);
  assert.equal(written.length, 1, 'the live version only');
  const controller = new AbortController();
  const cancelling = {
    beforePromote: () => {
      controller.abort();
      throw new Error('stopped');
    },
  };
  const stopped = await sync(await siteWith(WIDE), one, { tableSeams: cancelling, signal: controller.signal });
  // The failure is not turned into a warning: the cancelled job selects nothing.
  assert.notEqual(stopped.result.status, 'selected', JSON.stringify(stopped.result));
  assert.equal(stopped.result.snapshot, null);
  assert.ok(!stopped.result.diagnostics.some((d) => d.code === 'COLLECTION_TABLE_UNWRITTEN'));
});

const SHARED = () => ({
  live: codeOf({ fields: ['id', 'title'] }),
  waiting: codeOf({ fields: ['id', 'title', 'notes'] }),
});

test('unions take no scratch disk: a small disk limit that fits the live reads keeps the union too', T, async () => {
  // events is shared with the waiting code, places is a live table read after it. The union of events (about 64 KiB)
  // is twice the job's scratch disk: staged there, it would have failed the live read of places. The live reads
  // themselves use a few scratch folders (a few blocks of 4 KiB on Linux), well within it.
  const big = `id,title,notes\n${Array.from({ length: 200 }, (_, i) => `k${i},${'t'.repeat(10)},${'n'.repeat(300)}`).join('\n')}\n`;
  const site = await twoTableSite(big);
  const both = { live: twoCollections(['id', 'title']), waiting: twoCollections(['id', 'title', 'notes']) };
  const union = Buffer.byteLength(big);
  assert.ok(union > 60_000);
  const { result } = await sync(site, both, { limits: { maxDiskBytes: Math.floor(union / 2) } });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'notes']);
  assert.ok(Object.hasOwn((await snapshotBytes(site)).tables, 'data/places.csv'));
});

test('a union whose write fails leaves no partial file and keeps the live table', T, async () => {
  const site = await siteWith(WIDE);
  let writes = 0;
  const tableSeams = {
    write: () => {
      writes += 1;
      if (writes === 2) throw new Error('the disk is full');
    },
  };
  const { result } = await sync(site, SHARED(), { tableSeams });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(warnings(result).includes('COLLECTION_TABLE_UNWRITTEN'), JSON.stringify(result.diagnostics));
  const { dir, manifest, table } = await keptTable(site);
  assert.deepEqual(table.columns, ['id', 'title']);
  const files = await readdir(path.join(dir, 'tables'));
  assert.deepEqual(files, [`${manifest.tables['data/events.csv'].slice(7)}.json`], 'only the live table');
});

/** local-markdown under another id, whose readTableFile throws from the `from`-th read of `failing` on. */
function throwingFrom(failing, from) {
  const local = createLocalMarkdown();
  let reads = 0;
  return {
    descriptor: { ...local.descriptor, id: 'throwing-markdown' },
    validateConfig: (settings) => local.validateConfig(settings),
    async create(settings, ctx) {
      const session = await local.create(settings, ctx);
      const readTableFile = (request, op) => {
        if (request.path === failing && (reads += 1) >= from) throw new Error('the upstream answered nonsense');
        return session.readTableFile(request, op);
      };
      return Object.assign(Object.create(session), { readTableFile, close: () => session.close() });
    },
  };
}

test('the second read of a shared file failing is a warning: the live table and live sync stay', T, async () => {
  const site = await siteWith(WIDE);
  const inline = inlineRegistry(throwingFrom('data/events.csv', 2));
  const wrapped = { ...site, sources: [site.sources[0], { ...site.sources[1], plugin: 'throwing-markdown' }] };
  const options = { registry: inline, publishedPages: NO_PUBLISHED, collections: async () => SHARED() };
  const result = await syncSource(wrapped, 'data', options);
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  // The failure keeps the plugin's own code and operation (it no longer collapses into COLLECTION_TABLE_UNWRITTEN).
  const failure = result.diagnostics.find((d) => d.severity === 'warning' && /the second read failed/.test(d.message));
  assert.ok(failure, JSON.stringify(result.diagnostics));
  assert.equal(failure.code, 'SOURCE_SYNC_FAILED');
  assert.equal(failure.operation, 'readTableFile');
  assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title']);
});

/** The smallest request budget a sync of `configs` selects with (each try on a fresh site). */
async function smallestBudget(configs) {
  for (let maxRequests = 1; maxRequests < 40; maxRequests += 1) {
    const { result } = await sync(await siteWith(WIDE), configs, { limits: { maxRequests } });
    if (result.status === 'selected') return maxRequests;
  }
  throw new Error('no budget under 40 selects');
}

test(
  'waiting rereads never spend a request of the job: the live minimum still selects, union included',
  T,
  async () => {
    const shared = SHARED();
    const live = await smallestBudget({ live: shared.live, waiting: null });
    const { result } = await sync(await siteWith(WIDE), shared, { limits: { maxRequests: live } });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    const site = await siteWith(WIDE);
    await sync(site, shared, { limits: { maxRequests: live } });
    assert.deepEqual((await keptTable(site)).table.columns, ['id', 'title', 'notes'], 'the union, on its own budget');
  },
);

/** Prepared code with `count` collections, each reading its own table file `data/p<i>.csv` (id, title). */
function preparedTables(count) {
  const field = (name) => ({ name, type: 'string', public: true });
  const model = { schema: 'foliwake-model/1', key: 'id', fields: ['id', 'title'].map(field) };
  const collection = (i) =>
    parseCollection(
      `p${i}`,
      JSON.stringify({
        schema: 'foliwake-collection/1',
        model: 'event',
        from: { source: 'data', path: `data/p${i}.csv` },
        rows: { acknowledge: `every row of p${i} is public` },
      }),
    );
  const collections = Array.from({ length: count }, (_, i) => collection(i));
  return checkCollectionSite([parseModel('event', JSON.stringify(model))], collections);
}

test('prepared-only reads that exhaust their requests are warnings; the live selection stays', T, async () => {
  const live = codeOf({ fields: ['id', 'title'] });
  const minimum = await smallestBudget({ live, waiting: null });
  const site = await siteWith(WIDE);
  const count = minimum + 3;
  for (let i = 0; i < count; i += 1) {
    await writeFile(
      path.join(site.stateDir, '..', 'data', 'data', `p${i}.csv`),
      `id,title
k${i},T${i}
`,
    );
  }
  const configs = { live, waiting: null, prepared: preparedTables(count) };
  const { result } = await sync(site, configs, { limits: { maxRequests: minimum } });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(errors(result), []);
  const spent = result.diagnostics.filter((d) => d.code === 'SOURCE_LIMIT_EXCEEDED');
  assert.ok(spent.length > 0, JSON.stringify(result.diagnostics));
  for (const warning of spent) {
    assert.equal(warning.severity, 'warning');
    assert.match(warning.message, /^the prepared code of the migration: collection p\d+: .*more than \d+ requests/);
  }
  const { tables } = await snapshotBytes(site);
  assert.ok(tables['data/events.csv'], 'the live table is kept');
  assert.equal(Object.keys(tables).length, 1 + count - spent.length, 'each prepared table read on its own budget');
});

test('a local file that changes between the two reads keeps its live projection, with a warning', T, async () => {
  const site = await siteWith(WIDE);
  const changed = WIDE.replace('k0,', 'k0x,');
  const file = path.join(site.stateDir, '..', 'data', 'data', 'events.csv');
  const tableSeams = { beforeUnions: () => writeFile(file, changed) };
  const { result, written } = await sync(site, SHARED(), { tableSeams });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(warnings(result).includes('COLLECTION_TABLE_CHANGED'), JSON.stringify(result.diagnostics));
  const { table } = await keptTable(site);
  assert.deepEqual(table.columns, ['id', 'title']);
  assert.equal(table.rows[0].cells[0], 'k0', 'the values the live columns were read with');
  assert.equal(written.length, 1, 'the live version only');
});
