// Sheet tabs in a source sync (structured-content.md §5.6): a plugin with `readTable` returns typed tables; the
// engine keeps each as a raw table under its tab's key, derives it at once and never lets the waiting code block
// live. A read without a revision marker is a warning. Moving a collection from a JSON file to a Sheet with the same
// rows and rules gives the same version, so a page reading it binds the same version.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel, SHEET_TABLE_SCHEMA } from '@foliwake/tabular-core';

import { currentVersions, loadPageEntities } from '../../dist/collections/page-entities.js';
import { siteTables } from '../../dist/collections/table-source.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { createPlugin as createLocalMarkdown } from '../../dist/sources/local-markdown/index.js';
import { readManifest, readSelection, snapshotDir } from '../../dist/sources/snapshots.js';
import { inlineRegistry, makeFolder, makeSite, NO_PUBLISHED, removeDir, tempDir } from '../sources/helpers.js';

const T = { timeout: 60_000 };
const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
    { name: 'year', type: 'int', public: true },
  ],
  display: { label: 'title' },
};

/** The code: `events` reads `from` of the source `data`; `extra` model fields are added. */
function codeOf(from = { source: 'data', path: 'Data/Events', tab: 'Events' }, extra = []) {
  const model = parseModel('event', JSON.stringify({ ...MODEL, fields: [...MODEL.fields, ...extra] }));
  const rows = { acknowledge: 'every row of events is public' };
  const collection = parseCollection(
    'events',
    JSON.stringify({ schema: 'foliwake-collection/1', model: 'event', from, rows }),
  );
  return checkCollectionSite([model], [collection]);
}

const s = (value) => ({ kind: 'string', value });
const n = (value) => ({ kind: 'number', value, text: String(value) });

/** A typed tab of events: headers id, title, Notes, year; Notes holds a value no code maps. */
function eventsTab(tab = 'Events') {
  const rows = [
    [s('nsw-1788'), s('New South Wales'), s('private note'), n(1788)],
    [s('qld-1859'), s('Queensland'), null, n(1859)],
  ];
  return { tab, timeZone: 'Australia/Sydney', rows: 3, headers: ['id', 'title', 'Notes', 'year'], rowsOf: rows };
}

/** The typed table of `sheet` holding only the columns `request.headers` name, as a plugin returns it. */
function typedTable(sheet, request) {
  const wanted = (h) => request.headers.some((c) => (c.localized ? h.startsWith(`${c.column}.`) : h === c.column));
  const columns = sheet.headers.flatMap((h, i) => (wanted(h) ? [i] : []));
  const data = columns.map((column) => ({ column, cells: sheet.rowsOf.map((row) => row[column] ?? null) }));
  const { tab, timeZone, rows, headers } = sheet;
  return { schema: SHEET_TABLE_SCHEMA, tab, timeZone, rows, columns: headers.length, headers, data };
}

/**
 * local-markdown with `readTable` over `sheets` (path → { revision, tabs, failure }). The first tab answers a null
 * tab; `failure` is a plugin error result (a missing scope).
 */
function sheetPlugin(sheets, calls = []) {
  const local = createLocalMarkdown();
  const descriptor = {
    ...local.descriptor,
    id: 'sheet-markdown',
    capabilities: { ...local.descriptor.capabilities, tables: true },
  };
  return {
    descriptor,
    validateConfig: (settings) => local.validateConfig(settings),
    async create(settings, ctx) {
      const session = await local.create(settings, ctx);
      const readTable = async (request) => {
        calls.push({ path: request.path, tab: request.tab, headers: request.headers.map((h) => h.column) });
        const { path: file, tab } = request;
        const diagnostic = (code) => ({
          code,
          severity: 'error',
          operation: 'readTable',
          source: ctx.sourceId,
          nativeId: null,
          origin: null,
          message: `no ${code}`,
          fix: code === 'SOURCE_SCOPE_MISSING' ? 'Reconnect the account and allow Google Sheets.' : null,
          retryable: false,
        });
        const sheet = sheets[file];
        if (sheet?.failure)
          return {
            kind: 'error',
            path: file,
            tab,
            diagnostic: diagnostic(sheet.failure),
            retryable: false,
            retryAfterMs: null,
          };
        const found = sheet && (tab === null ? sheet.tabs[0] : sheet.tabs.find((t) => t.tab === tab));
        if (!found) return { kind: 'missing', path: file, tab, diagnostic: diagnostic('COLLECTION_TABLE_MISSING') };
        // `revision` may be a function: a marker per read (the first read marked, the second not).
        const revision = typeof sheet.revision === 'function' ? sheet.revision() : sheet.revision;
        const table = typedTable(found, request);
        return {
          kind: 'ready',
          path: file,
          tab,
          table: sheet.answerTab ? { ...table, tab: sheet.answerTab } : table,
          revision,
        };
      };
      return Object.assign(Object.create(session), { readTable, close: () => session.close() });
    },
  };
}

async function siteWith() {
  const dir = await tempDir('collections-sheets');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await makeFolder(path.join(dir, 'data'), [{ file: 'about.md', id: 'about', pagePath: '/data/about', title: 'A' }]);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'data', plugin: 'sheet-markdown', owns: ['/data'], settings: { root: './data' } },
  ];
  return { dir, sources };
}

async function sync(sheets, configs, { site = null, calls = [] } = {}) {
  const plugin = sheetPlugin(sheets, calls);
  const registry = inlineRegistry(plugin, createLocalMarkdown());
  const where = site ?? (await siteWith());
  const built = makeSite({ dir: where.dir, sources: where.sources, registry });
  const written = [];
  const result = await syncSource(built, 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    collections: async () => configs,
    collectionVersions: async (derived) => void written.push(derived),
  });
  return { result, written, site: built, where };
}

const warnings = (result) => result.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);
const errors = (result) => result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const SHEETS = () => ({ 'Data/Events': { revision: 'version:12', tabs: [eventsTab()] } });

test(
  'a live Sheet tab is kept as a raw table under its key, without unmapped columns, derived at once',
  T,
  async () => {
    const calls = [];
    const { result, written, site } = await sync(SHEETS(), { live: codeOf(), waiting: null }, { calls });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.deepEqual(calls, [{ path: 'Data/Events', tab: 'Events', headers: ['id', 'title', 'year'] }]);
    const selection = await readSelection(site, 'data');
    const manifest = await readManifest(site, 'data', selection.snapshot);
    const digest = manifest.tables['Data/Events\\Events'];
    assert.ok(digest, JSON.stringify(manifest.tables));
    const file = path.join(snapshotDir(site, 'data', selection.snapshot), 'tables', `${digest.slice(7)}.json`);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(raw.format, 'sheet');
    assert.equal(raw.timeZone, 'Australia/Sydney');
    assert.deepEqual(raw.columns, ['id', 'title', 'year']);
    assert.ok(!JSON.stringify(raw).includes('private note'), 'an unmapped column is never kept');
    assert.equal(written.length, 1);
    assert.equal(written[0].version.record.count, 2);
  },
);

test(
  'waiting code names a Sheet on a connection without the scope, or a missing tab: live is selected',
  T,
  async () => {
    const sheets = { ...SHEETS(), 'Data/Places': { failure: 'SOURCE_SCOPE_MISSING' } };
    const scope = await sync(sheets, { live: codeOf(), waiting: codeOf({ source: 'data', path: 'Data/Places' }) });
    assert.equal(scope.result.status, 'selected', JSON.stringify(scope.result.diagnostics));
    assert.ok(warnings(scope.result).includes('SOURCE_SCOPE_MISSING'), JSON.stringify(scope.result.diagnostics));
    const tab = await sync(SHEETS(), {
      live: codeOf(),
      waiting: codeOf({ source: 'data', path: 'Data/Events', tab: 'Gone' }),
    });
    assert.equal(tab.result.status, 'selected', JSON.stringify(tab.result.diagnostics));
    const missing = tab.result.diagnostics.find((d) => d.code === 'COLLECTION_TABLE_MISSING');
    assert.equal(missing.severity, 'warning');
    assert.match(missing.message, /code waiting in preview.*Data\/Events, tab "Gone"/);
  },
);

test('live code decides: a missing Sheet, a missing scope or a bad cell fails the sync', T, async () => {
  const gone = await sync({}, { live: codeOf(), waiting: null });
  assert.notEqual(gone.result.status, 'selected');
  assert.ok(errors(gone.result).includes('COLLECTION_TABLE_MISSING'));
  const scope = await sync({ 'Data/Events': { failure: 'SOURCE_SCOPE_MISSING' } }, { live: codeOf(), waiting: null });
  assert.ok(errors(scope.result).includes('SOURCE_SCOPE_MISSING'));
  const sheets = SHEETS();
  sheets['Data/Events'].tabs[0].rowsOf[1][3] = s('soon');
  const bad = await sync(sheets, { live: codeOf(), waiting: null });
  const row = bad.result.diagnostics.find((d) => d.code === 'ROW_INVALID');
  assert.match(row.message, /Data\/Events, tab "Events": row 3, column "year"/);
  assert.ok(!row.message.includes('soon'), 'no cell value in a report');
});

test('waiting code reads more columns of a shared tab: one more read, the union kept', T, async () => {
  const calls = [];
  const extra = [{ name: 'notes', type: 'string', public: true }];
  const configs = { live: codeOf(), waiting: codeOf(undefined, extra) };
  const { result, written } = await sync(
    { 'Data/Events': { revision: '7', tabs: [{ ...eventsTab(), headers: ['id', 'title', 'notes', 'year'] }] } },
    configs,
    { calls },
  );
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.deepEqual(
    calls.map((c) => c.headers),
    [
      ['id', 'title', 'year'],
      ['id', 'title', 'year', 'notes'],
    ],
  );
  assert.equal(written.length, 2);
});

test('no revision marker: the table is read and kept, and the sync says it was not checked', T, async () => {
  const sheets = { 'Data/Events': { revision: null, tabs: [eventsTab()] } };
  const { result } = await sync(sheets, { live: codeOf(), waiting: null });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const note = result.diagnostics.find((d) => d.code === 'SOURCE_REVISION_MISSING');
  assert.equal(note.severity, 'warning');
  assert.match(note.message, /identified by its digest/);
});

test('a plugin without readTable reads no Sheets: COLLECTION_TABLE_UNSUPPORTED', T, async () => {
  const where = await siteWith();
  where.sources[1] = { ...where.sources[1], plugin: 'local-markdown' };
  const registry = inlineRegistry(createLocalMarkdown(), {
    ...createLocalMarkdown(),
    descriptor: { ...createLocalMarkdown().descriptor, id: 'plain-markdown' },
  });
  where.sources[1].plugin = 'plain-markdown';
  const site = makeSite({ dir: where.dir, sources: where.sources, registry });
  const configs = { live: codeOf(), waiting: null };
  const result = await syncSource(site, 'data', {
    registry,
    publishedPages: NO_PUBLISHED,
    collections: async () => configs,
  });
  assert.ok(errors(result).includes('COLLECTION_TABLE_UNSUPPORTED'), JSON.stringify(result.diagnostics));
  assert.match(
    result.diagnostics.find((d) => d.code === 'COLLECTION_TABLE_UNSUPPORTED').message,
    /reads no Google Sheets/,
  );
});

test('moving a collection from a JSON file to a Sheet with the same rows binds the same version', T, async () => {
  const json = await siteWith();
  await mkdir(path.join(json.dir, 'data', 'data'), { recursive: true });
  const rows = [
    { id: 'nsw-1788', title: 'New South Wales', year: 1788 },
    { id: 'qld-1859', title: 'Queensland', year: 1859 },
  ];
  await writeFile(path.join(json.dir, 'data', 'data', 'events.json'), JSON.stringify(rows));
  const fileCode = codeOf({ source: 'data', path: 'data/events.json' });
  const fromFile = await sync({}, { live: fileCode, waiting: null }, { site: json });
  assert.equal(fromFile.result.status, 'selected', JSON.stringify(fromFile.result.diagnostics));
  const sheetCode = codeOf();
  const fromSheet = await sync(SHEETS(), { live: sheetCode, waiting: null }, { site: json });
  assert.equal(fromSheet.result.status, 'selected', JSON.stringify(fromSheet.result.diagnostics));
  assert.equal(fromSheet.written[0].version.id, fromFile.written[0].version.id);
  const sheetVersions = currentVersions(await loadPageEntities(sheetCode, siteTables(fromSheet.site), 'en'));
  assert.deepEqual(sheetVersions, { events: fromFile.written[0].version.id }, 'a page binds the same version');
});

test('a plugin failure keeps its code, its fix and the operation readTable in the sync report', T, async () => {
  const sheets = { 'Data/Events': { failure: 'SOURCE_SCOPE_MISSING' } };
  const live = await sync(sheets, { live: codeOf(), waiting: null });
  const failure = live.result.diagnostics.find((d) => d.code === 'SOURCE_SCOPE_MISSING');
  assert.equal(failure.operation, 'readTable');
  assert.equal(failure.fix, 'Reconnect the account and allow Google Sheets.');
  const header = await sync(SHEETS(), { live: codeOf(undefined, [{ name: 'colour', type: 'string' }]), waiting: null });
  assert.equal(header.result.diagnostics.find((d) => d.code === 'COLLECTION_HEADER').operation, 'readTable');
});

test('the marker of the read that is kept counts: a union read without one is warned and recorded', T, async () => {
  let reads = 0;
  const revision = () => ((reads += 1) === 1 ? 'version:7' : null);
  const tab = { ...eventsTab(), headers: ['id', 'title', 'notes', 'year'] };
  const configs = { live: codeOf(), waiting: codeOf(undefined, [{ name: 'notes', type: 'string', public: true }]) };
  const { result, site } = await sync({ 'Data/Events': { revision, tabs: [tab] } }, configs);
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.equal(reads, 2);
  assert.ok(warnings(result).includes('SOURCE_REVISION_MISSING'), JSON.stringify(result.diagnostics));
  const manifest = await readManifest(site, 'data', (await readSelection(site, 'data')).snapshot);
  assert.deepEqual(manifest.tables_without_revision, ['Data/Events\\Events']);
  const marked = await sync(SHEETS(), { live: codeOf(), waiting: null });
  const markedManifest = await readManifest(marked.site, 'data', (await readSelection(marked.site, 'data')).snapshot);
  assert.equal(markedManifest.tables_without_revision, undefined, 'nothing recorded when every read had a marker');
});

test('a typed table of another tab than the one asked is refused as invalid output', T, async () => {
  const sheets = { 'Data/Events': { revision: '1', tabs: [eventsTab()], answerTab: 'Other' } };
  const { result } = await sync(sheets, { live: codeOf(), waiting: null });
  assert.notEqual(result.status, 'selected');
  assert.ok(JSON.stringify(result).includes('another tab'), JSON.stringify(result));
});
