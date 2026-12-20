// Google Sheets through the google-drive-markdown connector (structured-content.md §5.6), against the fake Drive and
// the fake Sheets API: a Sheet a collection names is found by its path in the scan's own folder listing and read
// with the shared Sheets reader. A Sheet outside the folder, a shortcut to one, or two of one name are never read.
// Without Sheets named, Sheets stay skipped Google-native files as before.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bool, num, sheetsApi, tab, text } from '../google-docs/sheets-fake.js';
import { DriveTree, makeOp, ok, openSession, page, scanAll, SHORTCUT_MIME, validators } from './helpers.js';

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const T = { timeout: 30_000 };
const TABLES = [{ path: 'Data/Events', tab: 'Events' }];
const HEADERS = ['id', 'title', 'year', 'ready'].map((column) => ({ column, localized: false }));

function eventsBook() {
  const rows = [
    [text('id'), text('title'), text('year'), text('ready')],
    [text('qld-1859'), text('Queensland'), num(1859), bool(true)],
  ];
  return { timeZone: 'Australia/Brisbane', tabs: [tab('Events', rows)] };
}

/** A tree with a page and the Sheet `Data/Events`, the fake Sheets API answering for its ID. */
function treeWith(extra = {}) {
  const tree = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }), ...extra });
  const id = tree.add('Data/Events', { mimeType: SHEET_MIME, version: 5 });
  const api = sheetsApi({ [id]: eventsBook() });
  tree.sheets = api.route;
  return { tree, id, api };
}

async function readTab(tree, request = {}, tables = TABLES) {
  const { session, drive } = await openSession({ tree, tables });
  const { op, logs } = makeOp(drive.fetch);
  const { handle } = await scanAll(session, op);
  const ask = {
    scanId: handle.scanId,
    path: 'Data/Events',
    tab: 'Events',
    headers: HEADERS,
    maxRows: 100,
    maxCells: 1000,
  };
  const result = await session.readTable({ ...ask, ...request }, op);
  ok(validators.validateTableResult(result, { path: result.path, tab: result.tab }), 'readTable');
  await session.close();
  return { result, logs };
}

test('a Sheet at a path of the folder tree is read as a typed table, never listed as a page', T, async () => {
  const { tree } = treeWith();
  const { session, drive } = await openSession({ tree, tables: TABLES });
  const { op } = makeOp(drive.fetch);
  const { items } = await scanAll(session, op);
  assert.deepEqual(
    items.map((i) => i.nativeId),
    ['home'],
  );
  await session.close();
  const { result } = await readTab(tree);
  assert.equal(result.kind, 'ready', JSON.stringify(result));
  assert.equal(result.revision, 'version:5');
  assert.equal(result.table.timeZone, 'Australia/Brisbane');
  assert.deepEqual(result.table.data.find((d) => d.column === 2).cells, [
    { kind: 'number', value: 1859, text: '1859' },
  ]);
});

test('a Sheet outside the folder, a shortcut to one, a missing one, or two of one name are never read', T, async () => {
  const outside = treeWith();
  outside.tree.files[outside.id].parents = ['someOtherFolder000000'];
  assert.equal((await readTab(outside.tree)).result.kind, 'missing');
  const shortcut = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  shortcut.add('Data/Events', { mimeType: SHORTCUT_MIME });
  const viaShortcut = (await readTab(shortcut)).result;
  assert.equal(viaShortcut.kind, 'missing');
  assert.match(viaShortcut.diagnostic.message, /shortcut/);
  const twice = treeWith();
  twice.tree.add('Data/Events', { mimeType: SHEET_MIME, version: 1 });
  assert.equal((await readTab(twice.tree)).result.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.equal((await readTab(treeWith().tree, { path: 'Data/Gone' })).result.kind, 'missing');
});

test('the Sheets API switched off is SOURCE_SCOPE_MISSING', T, async () => {
  const { tree, id } = treeWith();
  tree.sheets = sheetsApi({ [id]: { ...eventsBook(), disabled: 'SERVICE_DISABLED' } }).route;
  const { result } = await readTab(tree);
  assert.equal(result.diagnostic.code, 'SOURCE_SCOPE_MISSING');
  assert.match(result.diagnostic.fix, /Google Sheets API/);
});

test('without Sheets named, a Sheet is a skipped Google-native file as before', T, async () => {
  const { tree } = treeWith();
  const { session, drive } = await openSession({ tree });
  const { op, logs } = makeOp(drive.fetch);
  const { handle } = await scanAll(session, op);
  assert.ok(
    logs.some((line) => /Data\/Events is a Google-native file/.test(line)),
    logs.join('\n'),
  );
  const ask = { scanId: handle.scanId, path: 'Data/Events', tab: null, headers: HEADERS, maxRows: 100, maxCells: 1000 };
  assert.equal((await session.readTable(ask, op)).kind, 'missing');
  await session.close();
});

test('a Sheet or its folder moved out of the tree after the listing is never read', T, async () => {
  const moves = {
    'the Sheet moved to the root': (tree, id) => (tree.files[id].parents = [tree.root]),
    'its folder moved out of the tree': (tree) => (tree.files[tree.idOf('Data')].parents = ['someOtherFolder000000']),
    'its folder in the trash': (tree) => (tree.files[tree.idOf('Data')].trashed = true),
    'the Sheet gone': (tree, id) => delete tree.files[id],
  };
  for (const [name, move] of Object.entries(moves)) {
    const { tree, id, api } = treeWith();
    let moved = false;
    tree.onRequest = (req) => {
      if (moved || !req.url.includes(`/files/${id}?`)) return;
      moved = true;
      move(tree, id);
    };
    const { result } = await readTab(tree);
    assert.equal(result.kind, 'missing', `${name}: ${JSON.stringify(result)}`);
    assert.ok(!api.requests.some((u) => u.includes('effectiveValue')), `${name}: no data was read`);
  }
});

test('only the Sheet paths collections name are indexed', T, async () => {
  const { tree } = treeWith();
  tree.add('Data/Other', { mimeType: SHEET_MIME, version: 1 });
  tree.add('Data/Other', { mimeType: SHEET_MIME, version: 1 });
  // Two Sheets of a name no collection reads do not make the named one ambiguous, and are not read.
  const { result } = await readTab(tree);
  assert.equal(result.kind, 'ready', JSON.stringify(result));
});
