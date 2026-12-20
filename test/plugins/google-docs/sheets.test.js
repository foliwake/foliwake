// Google Sheets through the google-docs connector (structured-content.md §5.6), against the fake Sheets API with
// recorded-shape answers: a tab found by name among the folder's Sheets, read as a typed table of the requested
// columns only under one stability check; the grid limits before any data; the spreadsheets.readonly scope check;
// the Drive negative cases. Every result goes through the engine's validator.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin } from './installed.js';
import {
  DOC_GUIDE,
  FOLDER,
  guideSettings,
  listAll,
  guideState,
  makeOp,
  ok,
  openSession,
  validators as v,
} from './helpers.js';
import { bool, date, datetime, error, num, sheetsApi, tab, text } from './sheets-fake.js';

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const SHEET = '1EventsSheetAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = 'fldr0000000000OtherAAAA';
const T = { timeout: 30_000 };

/** The events tab: a private column C no collection maps, and one row of every kind of cell. */
function eventsTab(extra = {}) {
  return tab(
    'Events',
    [
      [text('id'), text('title'), text('Notes'), text('year'), text('ready'), text('day'), text('at'), text('err')],
      [
        text('nsw-1788'),
        text('New South Wales'),
        text('private'),
        num(1788),
        bool(true),
        date(-40_000, '1790-08-24'),
        datetime(45474.5, '2024-07-01 12:00'),
        error(),
      ],
      [text('qld-1859'), text('Queensland'), {}, num(7, '007')],
    ],
    extra,
  );
}

function stateWith(book = { timeZone: 'Australia/Sydney', tabs: [eventsTab()] }, hooks = {}, files = {}) {
  const sheets = sheetsApi({ [SHEET]: book }, hooks);
  const state = guideState();
  state.files[SHEET] = { name: 'Events', mimeType: SHEET_MIME, version: '12', parents: [FOLDER] };
  Object.assign(state.files, files);
  state.sheets = sheets.route;
  return { state, sheets };
}

const HEADERS = ['id', 'title', 'year', 'ready', 'day', 'at', 'err'].map((column) => ({ column, localized: false }));

async function readTab(t, { state, settings = guideSettings(), request = {}, credentials } = {}) {
  const plugin = createPlugin();
  const ctx = await openSession({ plugin, state, settings, ...(credentials ? { credentials } : {}) });
  t.after(() => ctx.session.close());
  const { op } = makeOp(ctx.google.fetch);
  const scan = await ctx.session.beginScan({ kind: 'all' }, op);
  const ask = { scanId: scan.scanId, path: 'Events', tab: 'Events', headers: HEADERS, maxRows: 100, maxCells: 1000 };
  const result = await ctx.session.readTable({ ...ask, ...request }, op);
  ok(v.validateTableResult(result, { path: result.path, tab: result.tab }), 'readTable');
  return { result, google: ctx.google, session: ctx.session, op, scan };
}

test('a tab is read as a typed table of the requested columns only, with its Drive version', T, async (t) => {
  const { state, sheets } = stateWith();
  const { result } = await readTab(t, { state });
  assert.equal(result.kind, 'ready', JSON.stringify(result));
  const { table, revision } = result;
  assert.equal(revision, 'version:12');
  assert.equal(table.timeZone, 'Australia/Sydney');
  assert.deepEqual([table.rows, table.columns], [3, 8]);
  assert.deepEqual(table.headers, ['id', 'title', 'Notes', 'year', 'ready', 'day', 'at', 'err']);
  assert.deepEqual(
    table.data.map((d) => d.column),
    [0, 1, 3, 4, 5, 6, 7],
  );
  const cells = Object.fromEntries(table.data.map((d) => [table.headers[d.column], d.cells]));
  assert.deepEqual(cells.year, [
    { kind: 'number', value: 1788, text: '1788' },
    { kind: 'number', value: 7, text: '007' },
  ]);
  assert.deepEqual(cells.ready, [{ kind: 'bool', value: true }]);
  assert.deepEqual(cells.day, [{ kind: 'date', value: -40_000 }]);
  assert.deepEqual(cells.at, [{ kind: 'datetime', value: 45474.5 }]);
  assert.deepEqual(cells.err, [{ kind: 'error' }]);
  const dataRequests = sheets.requests.filter((u) => u.includes('effectiveValue'));
  assert.ok(dataRequests.length > 0);
  for (const url of dataRequests)
    assert.ok(!new URL(url).searchParams.getAll('ranges').some((r) => r.includes('!C')), 'column C is never read');
  assert.ok(!JSON.stringify(table).includes('private'));
});

test('the first tab answers no tab; an unknown tab or a chart tab is missing', T, async (t) => {
  const book = {
    timeZone: 'UTC',
    tabs: [tab('Chart', [], { sheetId: 9, index: 1, sheetType: 'OBJECT' }), eventsTab()],
  };
  const first = await readTab(t, { state: stateWith(book).state, request: { tab: null } });
  assert.equal(first.result.kind, 'ready');
  assert.equal(first.result.table.tab, 'Events');
  const unknown = await readTab(t, { state: stateWith(book).state, request: { tab: 'Gone' } });
  assert.equal(unknown.result.kind, 'missing');
  assert.equal(unknown.result.diagnostic.code, 'COLLECTION_TABLE_MISSING');
  const chart = await readTab(t, { state: stateWith(book).state, request: { tab: 'Chart' } });
  assert.match(chart.result.diagnostic.message, /not a grid/);
});

test(
  'a header moved between the header row and the columns is read again; a Sheet that keeps changing is SOURCE_CHANGED',
  T,
  async (t) => {
    const book = { timeZone: 'UTC', tabs: [eventsTab()] };
    let moved = 0;
    const swap = (kind, url) => {
      if (kind !== 'ranges' || !url.includes('effectiveValue') || moved >= 1) return;
      moved += 1;
      for (const row of book.tabs[0].cells) [row[0], row[1]] = [row[1], row[0]];
    };
    const once = await readTab(t, { state: stateWith(book, { onSheets: swap }).state });
    assert.equal(once.result.kind, 'ready', JSON.stringify(once.result));
    assert.equal(once.result.table.headers[0], 'title', 'the second read sees the moved header');
    const always = { timeZone: 'UTC', tabs: [eventsTab()] };
    const swapAlways = (kind, url) => {
      if (kind === 'ranges' && url.includes('effectiveValue'))
        for (const row of always.tabs[0].cells) [row[0], row[1]] = [row[1], row[0]];
    };
    const changed = await readTab(t, { state: stateWith(always, { onSheets: swapAlways }).state });
    assert.equal(changed.result.kind, 'error');
    assert.equal(changed.result.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(changed.result.retryable, true);
  },
);

test('the Drive version must not move during the read', T, async (t) => {
  const { state } = stateWith(undefined, {
    onSheets: (kind) => {
      if (kind === 'ranges') state.files[SHEET].version = String(Number(state.files[SHEET].version) + 1);
    },
  });
  const { result } = await readTab(t, { state });
  assert.equal(result.diagnostic.code, 'SOURCE_CHANGED');
});

test('the grid is the boundary: one row over the limit is refused before any data is read', T, async (t) => {
  const over = stateWith({ timeZone: 'UTC', tabs: [eventsTab({ gridRows: 102 })] });
  const refused = await readTab(t, { state: over.state });
  assert.equal(refused.result.kind, 'error');
  assert.equal(refused.result.diagnostic.code, 'COLLECTION_TOO_LARGE');
  assert.match(refused.result.diagnostic.message, /102 rows, more than 101/);
  assert.ok(!over.sheets.requests.some((u) => u.includes('ranges=')), 'neither the header nor any data was read');
  const last = eventsTab({ gridRows: 101 });
  last.cells[100] = [text('last'), text('Last row')];
  const atLimit = await readTab(t, { state: stateWith({ timeZone: 'UTC', tabs: [last] }).state });
  assert.equal(atLimit.result.kind, 'ready');
  const ids = atLimit.result.table.data.find((d) => d.column === 0).cells;
  assert.deepEqual(ids.at(-1), { kind: 'string', value: 'last' });
  assert.equal(ids.length, 100, 'the last grid row is read');
  const cells = await readTab(t, { state: stateWith().state, request: { maxCells: 20 } });
  assert.equal(cells.result.diagnostic.code, 'COLLECTION_TOO_LARGE');
});

test('no Drive version: the read is kept with revision null', T, async (t) => {
  const { state } = stateWith();
  delete state.files[SHEET].version;
  const { result } = await readTab(t, { state });
  assert.equal(result.kind, 'ready');
  assert.equal(result.revision, null);
});

test(
  'a grant without spreadsheets.readonly, or the Sheets API off, is SOURCE_SCOPE_MISSING; pages still read',
  T,
  async (t) => {
    const settings = guideSettings({ auth: 'oauth-refresh-token' });
    const credentials = { oauthClientId: 'client-1.apps.example', oauthRefreshToken: '1//refresh-token-fixture-0001' };
    const { state } = stateWith();
    Object.assign(state, { refreshToken: credentials.oauthRefreshToken, clientId: credentials.oauthClientId });
    const old = await readTab(t, { state, settings, credentials });
    assert.equal(old.result.diagnostic.code, 'SOURCE_SCOPE_MISSING');
    assert.match(old.result.diagnostic.fix, /renewed once/);
    assert.ok(
      !old.google.requests.some((r) => r.url.startsWith('https://sheets.')),
      'checked before the first Sheets read',
    );
    await listAll(old.session, old.scan.scanId, old.op);
    const request = { scanId: old.scan.scanId, nativeId: DOC_GUIDE, pageId: 'guide', expectedRevision: '41' };
    const page = await old.session.readPage(request, old.op);
    assert.equal(page.kind, 'ready', 'the pages of the old grant still read');
    const disabled = stateWith({ timeZone: 'UTC', tabs: [eventsTab()], disabled: 'SERVICE_DISABLED' });
    const off = await readTab(t, { state: disabled.state });
    assert.equal(off.result.diagnostic.code, 'SOURCE_SCOPE_MISSING');
    assert.ok(!off.result.diagnostic.message.includes('SECRET-PROVIDER-MESSAGE'));
  },
);

test('a Sheet is found only by name in the configured folder: not elsewhere, not twice, not by path', T, async (t) => {
  const elsewhere = stateWith(undefined, {}, {}).state;
  elsewhere.files[SHEET].parents = [OTHER];
  const outside = await readTab(t, { state: elsewhere });
  assert.equal(outside.result.kind, 'missing');
  const twice = stateWith(
    undefined,
    {},
    {
      '1EventsCopyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB': {
        name: 'Events',
        mimeType: SHEET_MIME,
        version: '1',
        parents: [FOLDER],
      },
    },
  ).state;
  const ambiguous = await readTab(t, { state: twice });
  assert.equal(ambiguous.result.diagnostic.code, 'SOURCE_UNSUPPORTED');
  const nested = await readTab(t, { state: stateWith().state, request: { path: 'Data/Events' } });
  assert.equal(nested.result.kind, 'missing');
  const list = guideSettings({ folderId: undefined });
  delete list.folderId;
  const noFolder = await readTab(t, { state: stateWith().state, settings: list });
  assert.match(noFolder.result.diagnostic.message, /configured folder only/);
});

test('an answer that is not JSON is a retryable error, never a short table', T, async (t) => {
  const { state } = stateWith();
  const route = state.sheets;
  const cut = () => new Response('{"sheets": [', { status: 200, headers: { 'content-type': 'application/json' } });
  state.sheets = async (url, req) => (url.includes('effectiveValue') ? cut() : route(url, req));
  const { result } = await readTab(t, { state });
  assert.equal(result.kind, 'error');
  assert.equal(result.retryable, true);
});

test('bytes per cell of a recorded-shape answer: the 100 000 cell limit stays under the response cap', T, async (t) => {
  const rows = [[text('id'), text('title'), text('year')]];
  for (let i = 0; i < 1000; i += 1)
    rows.push([text(`event-${i}`), text(`A title of event number ${i}`), num(1800 + i)]);
  const book = { timeZone: 'UTC', tabs: [tab('Events', rows)] };
  const { state } = stateWith(book);
  let bytes = 0;
  const route = state.sheets;
  state.sheets = async (url, req) => {
    const answer = await route(url, req);
    if (url.includes('effectiveValue')) bytes += (await answer.clone().arrayBuffer()).byteLength;
    return answer;
  };
  const headers = ['id', 'title', 'year'].map((column) => ({ column, localized: false }));
  const { result } = await readTab(t, { state, request: { headers, maxRows: 2000, maxCells: 10_000 } });
  assert.equal(result.kind, 'ready');
  const perCell = bytes / (1001 * 3);
  t.diagnostic(`recorded-shape answer: ${perCell.toFixed(1)} bytes per cell`);
  assert.ok(perCell * 100_000 < 20 * 1_048_576, `${perCell} bytes per cell`);
});

test('a Sheet moved out of the folder, trashed or gone after the listing is never read', T, async (t) => {
  const cases = [
    [(file) => (file.parents = [OTHER]), /no longer in the configured folder/],
    [(file) => (file.trashed = true), /no longer in the configured folder/],
    [(file) => (file.mimeType = 'application/vnd.google-apps.document'), /no longer in the configured folder/],
    [null, /gone or no longer shared/],
  ];
  for (const [change, why] of cases) {
    const { state, sheets } = stateWith();
    // The first metadata read of the Sheet comes after the folder listing found it.
    state.onRequest = (req) => {
      if (!req.url.includes(`/files/${SHEET}?`) || state.moved) return;
      state.moved = true;
      if (change === null) delete state.files[SHEET];
      else change(state.files[SHEET]);
    };
    const { result } = await readTab(t, { state });
    assert.equal(result.kind, 'error', JSON.stringify(result));
    assert.equal(result.diagnostic.code, 'COLLECTION_TABLE_MISSING');
    assert.match(result.diagnostic.message, why);
    assert.ok(!sheets.requests.some((u) => u.includes('effectiveValue')), 'no data of it was read');
  }
});

/** A Sheets route whose column answers are changed by `damage` (valid JSON of another shape). */
function damaged(state, damage) {
  const route = state.sheets;
  state.sheets = async (url, req) => {
    const answer = await route(url, req);
    if (!url.includes('effectiveValue')) return answer;
    const json = await answer.json();
    damage(json.sheets[0].data[0]);
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('a damaged answer is a retryable error, never a shorter table', T, async (t) => {
  const corruptions = {
    'a row that is no object': (d) => (d.rowData[1] = 'row'),
    'values that are no list': (d) => (d.rowData[1].values = { 0: {} }),
    'a cell that is no object': (d) => (d.rowData[1].values[0] = null),
    'two kinds of value at once': (d) => (d.rowData[1].values[0].effectiveValue = { stringValue: 'a', numberValue: 1 }),
    'a number that is text': (d) => (d.rowData[1].values[0].effectiveValue = { numberValue: '1' }),
    'an unknown kind of value': (d) => (d.rowData[1].values[0].effectiveValue = { dateValue: 1 }),
    'a shown text that is no text': (d) => (d.rowData[1].values[0].formattedValue = 7),
    'more rows than the grid': (d) => d.rowData.push({ values: [{}] }, { values: [{}] }),
    'more cells than one column': (d) => d.rowData[1].values.push({}),
    'a shown text without a value': (d) => delete d.rowData[1].values[0].effectiveValue,
    'a shown text with an empty value': (d) => (d.rowData[1].values[0].effectiveValue = {}),
    'a start row that is no number': (d) => (d.startRow = 'x'),
  };
  for (const [name, damage] of Object.entries(corruptions)) {
    const { state } = stateWith();
    damaged(state, damage);
    const { result } = await readTab(t, { state });
    assert.equal(result.kind, 'error', `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.diagnostic.code, 'SOURCE_UNAVAILABLE', name);
    assert.equal(result.retryable, true, name);
  }
});

test('a number keeps the text it shows, also none: a hidden 7 is not the text "7"', T, async (t) => {
  const rows = [
    [text('id'), text('year')],
    [num(7, ''), num(1859, '1,859')],
  ];
  const { state } = stateWith({ timeZone: 'UTC', tabs: [tab('Events', rows)] });
  const headers = ['id', 'year'].map((column) => ({ column, localized: false }));
  const { result } = await readTab(t, { state, request: { headers } });
  assert.deepEqual(
    result.table.data.map((d) => d.cells),
    [[{ kind: 'number', value: 7, text: '' }], [{ kind: 'number', value: 1859, text: '1,859' }]],
  );
});

/** A Sheets route whose header answer is changed by `damage`. */
function damagedHeader(state, damage) {
  const route = state.sheets;
  state.sheets = async (url, req) => {
    const answer = await route(url, req);
    if (!new URL(url).searchParams.has('ranges') || url.includes('effectiveValue')) return answer;
    const json = await answer.json();
    damage(json.sheets[0].data[0]);
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('a header answer placed elsewhere than A1 is refused, never read as row 1', T, async (t) => {
  for (const [name, damage] of Object.entries({
    'a header range starting at row 2': (d) => (d.startRow = 1),
    'a header range starting at column B': (d) => (d.startColumn = 1),
  })) {
    const { state } = stateWith();
    damagedHeader(state, damage);
    const { result } = await readTab(t, { state });
    assert.equal(result.kind, 'error', `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.diagnostic.code, 'SOURCE_UNAVAILABLE', name);
    assert.equal(result.retryable, true, name);
  }
});

test('blank cells, an empty value and a hidden number stay accepted', T, async (t) => {
  const rows = [
    [text('id'), text('n'), text('note')],
    [text('a'), num(7, ''), {}],
    [text('b'), { effectiveValue: {} }],
  ];
  const { state } = stateWith({ timeZone: 'UTC', tabs: [tab('Events', rows)] });
  const headers = ['id', 'n', 'note'].map((column) => ({ column, localized: false }));
  const { result } = await readTab(t, { state, request: { headers } });
  assert.equal(result.kind, 'ready', JSON.stringify(result));
  const cells = Object.fromEntries(result.table.data.map((d) => [result.table.headers[d.column], d.cells]));
  assert.deepEqual(cells.n, [{ kind: 'number', value: 7, text: '' }]);
  assert.deepEqual(cells.note, []);
});
