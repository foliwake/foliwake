import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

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
          return { kind: 'ready', path, tab: name, table: tab(state.status), revision: 'r1' };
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
