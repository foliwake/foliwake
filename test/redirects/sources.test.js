import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';
import { folderReading } from '../../dist/collections/reading.js';
import { siteTables } from '../../dist/collections/table-source.js';
import { readRedirects } from '../../dist/redirects/read.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { createPlugin } from '../../dist/sources/local-markdown/index.js';
import { readSelection } from '../../dist/sources/snapshots.js';
import { inlineRegistry, makeFolder, makeSite, NO_PUBLISHED, removeDir, tempDir } from '../sources/helpers.js';

const csv = { source: 'data', path: 'moves.csv', tab: null };
const sheet = { source: 'data', path: 'Old links', tab: 'Moves' };

async function folder(t) {
  const dir = await tempDir('redirects');
  t.after(() => removeDir(dir));
  const root = await makeFolder(path.join(dir, 'data'), [{ file: 'new.md', id: 'new', pagePath: '/data/new' }]);
  return { dir, root };
}

test('an unavailable table differs from an empty one, and credentials cannot enter a rule', async (t) => {
  const { root } = await folder(t);
  const reading = folderReading(root, ['example-credential']);
  const read = () => readRedirects([csv], reading, null);
  assert.equal((await read()).errors[0].code, 'REDIRECT_TABLE_INVALID');
  await writeFile(path.join(root, csv.path), 'Source,Destination\n');
  assert.deepEqual(await read(), { rows: [], errors: [] });
  await writeFile(path.join(root, csv.path), 'Source,Destination\n/a,/end?token=example-credential');
  const result = await read();
  assert.equal(result.errors[0].code, 'REDIRECT_CREDENTIAL');
  assert.equal(JSON.stringify(result).includes('example-credential'), false);
  await writeFile(path.join(root, csv.path), 'Source,Destination\n/a,/end?token=example%2Dcredential');
  const encoded = await read();
  assert.equal(encoded.errors[0].code, 'REDIRECT_CREDENTIAL');
  assert.equal(encoded.errors[0].column, 'Destination');
  assert.deepEqual(encoded.rows, []);
});

function tab(status) {
  const headers = ['Source', 'Comment', 'Destination', 'Status'];
  return {
    schema: 'sheet-table/1',
    tab: sheet.tab,
    timeZone: 'UTC',
    columns: headers.length,
    rows: 3,
    headers,
    data: [
      { column: 0, cells: [null, { kind: 'string', value: '/old' }] },
      { column: 2, cells: [null, { kind: 'string', value: '/data/new' }] },
      { column: 3, cells: [null, { kind: 'number', value: status, text: String(status) }] },
    ],
  };
}

function sourcePlugin(state) {
  const local = createPlugin();
  const capabilities = { ...local.descriptor.capabilities, tables: true };
  return {
    ...local,
    descriptor: { ...local.descriptor, id: 'table-reader', capabilities },
    async create(settings, context) {
      const session = await local.create(settings, context);
      return {
        ...session,
        async readTable({ path, tab: name, headers }) {
          state.headers = headers.map(({ column }) => column);
          const table = state.large ? largeTab(name) : tab(state.status);
          if (state.shared) {
            table.headers[1] = 'id';
            table.data.splice(1, 0, { column: 1, cells: [null, { kind: 'string', value: 'item' }] });
            table.data = table.data.filter(({ column }) => state.headers.includes(table.headers[column]));
          }
          return { kind: 'ready', path, tab: name, table, revision: 'r1' };
        },
      };
    },
  };
}

test('sync selects pages despite table errors and pins CSV and Sheet rows without collections', async (t) => {
  const { dir, root } = await folder(t);
  const state = { status: 307 };
  const registry = inlineRegistry(createPlugin(), sourcePlugin(state));
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'data', plugin: 'table-reader', owns: ['/data'], settings: { root: './data' } },
  ];
  const site = makeSite({ dir, sources, registry });
  const sync = () =>
    syncSource(site, 'data', {
      registry,
      publishedPages: NO_PUBLISHED,
      siteBlocks: async () => ({ pack: null, redirects: [sheet, csv] }),
    });
  const first = await sync();
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  assert.deepEqual(state.headers, ['Source', 'Destination', 'Status']);
  const codes = first.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);
  assert.ok(codes.includes('COLLECTION_TABLE_MISSING'), JSON.stringify(codes));
  assert.ok(codes.includes('REDIRECT_STATUS_INVALID'));
  const pinned = await readSelection(site, 'data');
  state.status = 308;
  await writeFile(path.join(root, 'moves.csv'), 'Source,Destination,Comment\n/b,/data/new,private');
  const second = await sync();
  assert.equal(second.status, 'selected', JSON.stringify(second.diagnostics));
  const reading = { tables: (pins) => siteTables(site, pins), secrets: async () => () => false };
  const before = await readRedirects([sheet, csv], reading, { data: pinned });
  assert.equal(before.errors.length, 2);
  assert.equal(before.errors[0].at.row, 3);
  const after = await readRedirects([sheet, csv], reading, null);
  assert.deepEqual(after.errors, []);
  assert.deepEqual(
    after.rows.map((row) => row.status),
    [308, 301],
  );
});

function sharedCollection(from) {
  const fields = [{ name: 'id', type: 'string', public: true }];
  const model = parseModel('event', JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields }));
  const rows = { acknowledge: 'every row of events is public' };
  const source = from.tab ? from : { source: from.source, path: from.path };
  const config = { schema: 'foliwake-collection/1', model: 'event', from: source, rows };
  return checkCollectionSite([model], [parseCollection('events', JSON.stringify(config))]);
}

for (const from of [csv, sheet]) {
  test('a collection and redirects share ' + from.path + ' without weakening the live checks', async (t) => {
    const { root, dir } = await folder(t);
    const state = { status: 302, shared: true };
    const registry = inlineRegistry(createPlugin(), sourcePlugin(state));
    const sources = [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
      { id: 'data', plugin: 'table-reader', owns: ['/data'], settings: { root: './data' } },
    ];
    const site = makeSite({ dir, sources, registry });
    const file = path.join(root, csv.path);
    await writeFile(file, 'id,Source,Destination,Status\nitem,/old,/data/new,302\n');
    const written = [];
    const sync = () =>
      syncSource(site, 'data', {
        registry,
        publishedPages: NO_PUBLISHED,
        collections: async () => ({ live: sharedCollection(from), waiting: null }),
        collectionVersions: async (derived) => written.push(derived.version.id),
        siteBlocks: async () => ({ pack: null, redirects: [from] }),
      });
    const first = await sync();
    assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
    assert.equal(written.length, 1);
    const reading = { tables: (pins) => siteTables(site, pins), secrets: async () => () => false };
    const input = await readRedirects([from], reading, null);
    assert.deepEqual(input.errors, []);
    assert.equal(input.rows[0].status, 302);
    assert.equal(input.rows[0].destination, '/data/new');
    await writeFile(file, 'id,Source,Destination,Status\nitem,/old,/data/new,307\n');
    state.status = 307;
    const second = await sync();
    assert.equal(second.status, 'selected');
    assert.ok(second.diagnostics.some((d) => d.code === 'REDIRECT_STATUS_INVALID'));
    assert.deepEqual(written, [written[0], written[0]]);
    if (from === csv) {
      await writeFile(file, 'id\nitem\n');
      const partial = await sync();
      assert.equal(partial.status, 'selected');
      assert.ok(partial.diagnostics.some((d) => d.severity === 'warning'));
      assert.ok((await readRedirects([from], reading, null)).errors.length);
      await writeFile(file, 'Source,Destination\n/a,/data/new\n');
      const broken = await sync();
      assert.notEqual(broken.status, 'selected');
      assert.ok(broken.diagnostics.some((d) => d.severity === 'error'));
    }
  });
}

function largeTab(name) {
  const headers = ['Source', 'Destination', 'Status'];
  const cells = (value) => Array.from({ length: 25000 }, (_, i) => ({ kind: 'string', value: value(i) }));
  const data = [
    { column: 0, cells: cells((i) => '/' + name + '/' + i) },
    { column: 1, cells: cells(() => '/data/new') },
    { column: 2, cells: cells(() => '301') },
  ];
  return { schema: 'sheet-table/1', tab: name, timeZone: 'UTC', columns: 3, rows: 25001, headers, data };
}

test('four Sheet tabs share one site allowance with a CSV in the project folder', async (t) => {
  const { dir, root } = await folder(t);
  const tabs = ['en', 'de', 'es', 'fr'].map((tab) => ({ ...sheet, tab }));
  const registry = inlineRegistry(createPlugin(), sourcePlugin({ large: true }));
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'data', plugin: 'table-reader', owns: ['/data'], settings: { root: './data' } },
  ];
  const site = makeSite({ dir, sources, registry });
  await writeFile(path.join(root, csv.path), 'Source,Destination\n/extra,/data/new\n');
  const result = await syncSource(site, 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    siteBlocks: async () => ({ pack: null, redirects: [...tabs, csv] }),
  });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const reading = { tables: (pins) => siteTables(site, pins), secrets: async () => () => false };
  const checked = await readRedirects(tabs, reading, null);
  assert.deepEqual(checked.errors, []);
  assert.equal(checked.rows.length, 100000);
  assert.equal(checked.rows.at(-1).at.tab, 'fr');
  assert.equal(checked.rows.at(-1).at.row, 25001);
  const tooMany = await readRedirects([...tabs, csv], reading, null);
  assert.deepEqual(tooMany.rows, []);
  assert.match(tooMany.errors[0].fix, /100,000 rows/);
});
