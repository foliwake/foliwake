// Sheet tabs as raw tables (structured-content.md §5.6, §5.7): the typed table a plugin returns, the header row,
// the grid limits, and every cell rule, with recorded-shape typed cells. Equal rows from a JSON file and from a
// Sheet give one version ID. No report holds a cell value.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkCollectionSite,
  columnRequests,
  derive,
  parseCollection,
  parseModel,
  parseRawTable,
  readTable,
  SHEET_TABLE_SCHEMA,
  sheetColumnIndexes,
  sheetTableBytes,
  TABLE_LIMITS,
  tableBytes,
} from '@foliwake/tabular-core';

const T = { timeout: 60_000 };
const bytes = (text) => new TextEncoder().encode(text);

export const s = (value) => ({ kind: 'string', value });
export const n = (value, text = String(value)) => ({ kind: 'number', value, text });
export const b = (value) => ({ kind: 'bool', value });
export const d = (value) => ({ kind: 'date', value });
export const t = (value) => ({ kind: 'datetime', value });
export const e = () => ({ kind: 'error' });

/** The serial number of a UTC wall-clock date and time (days since 1899-12-30). */
const serial = (y, m, day, h = 0, min = 0) => (Date.UTC(y, m - 1, day, h, min) - Date.UTC(1899, 11, 30)) / 86_400_000;

/** A typed table: `rows` are data rows (row 2 on) of every header's column; `gridRows` defaults to the rows given. */
function sheetOf(headers, rows, { gridRows = rows.length + 1, timeZone = 'Europe/Berlin', read = null } = {}) {
  const columns = read ?? headers.map((_, i) => i);
  const data = columns.map((column) => ({ column, cells: rows.map((row) => row[column] ?? null) }));
  return {
    schema: SHEET_TABLE_SCHEMA,
    tab: 'Events',
    timeZone,
    rows: gridRows,
    columns: headers.length,
    headers,
    data,
  };
}

function siteOf(fields, from = { path: 'Data/Events', tab: 'Events' }, rows = null) {
  const model = parseModel('thing', JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields }));
  const config = { schema: 'foliwake-collection/1', model: 'thing', from };
  config.rows = rows ?? { acknowledge: 'every row of things is public' };
  const collection = parseCollection('things', JSON.stringify(config));
  checkCollectionSite([model], [collection]);
  return { model, collection };
}

const ID = { name: 'id', type: 'string', public: true };

function deriveSheet(fields, sheet, { rows = null, limits = TABLE_LIMITS } = {}) {
  const { model, collection } = siteOf(fields, undefined, rows);
  const table = readTable(sheetTableBytes(sheet), 'sheet', columnRequests(model, collection), limits);
  return derive(parseRawTable(tableBytes(table)), model, collection);
}

const rowsOf = (derived) => JSON.parse(JSON.stringify(derived.version.blobs.rows));

/** The value of field `v` of one row whose cell is `cell`, or the refusal. */
function valueOf(type, cell, zone) {
  const fields = [ID, { name: 'v', ...(typeof type === 'string' ? { type } : type), public: true }];
  return rowsOf(deriveSheet(fields, sheetOf(['id', 'v'], [[s('a'), cell]], { timeZone: zone })))[0].v;
}

function refusal(run, code) {
  let error;
  assert.throws(run, (caught) => (error = caught).code === code);
  return error;
}

test('accepted cells per type: the model decides the type, the effective value is read', T, () => {
  const cases = [
    ['int', n(1859), 1859],
    ['int', s('1859'), 1859],
    ['decimal', n(0.1), '0.1'],
    ['decimal', n(1e-7), '0.0000001'],
    ['decimal', s('12.50'), '12.50'],
    ['bool', b(true), true],
    ['bool', s('false'), false],
    ['date', d(serial(1859, 6, 6)), '1859-06-06'],
    ['date', s('1901-01-01'), '1901-01-01'],
    ['datetime', t(serial(2024, 1, 15, 9, 30)), '2024-01-15T09:30:00+01:00'],
    ['datetime', t(serial(2024, 7, 1, 12)), '2024-07-01T12:00:00+02:00'],
    ['datetime', s('2024-07-01T10:00:00Z'), '2024-07-01T10:00:00Z'],
    ['string', s('Queensland'), 'Queensland'],
    ['string', n(1859, '1859'), '1859'],
    ['string', null, null],
    [{ type: 'json', acknowledgeSubtree: 'all of v is public' }, s('{"a":1}'), { a: 1 }],
  ];
  for (const [type, cell, expected] of cases) assert.deepEqual(valueOf(type, cell), expected, JSON.stringify(cell));
});

test('a date-time is a wall clock in the spreadsheet time zone; a skipped or repeated time is refused', T, () => {
  assert.equal(valueOf('datetime', t(serial(2024, 1, 15, 9, 30)), 'UTC'), '2024-01-15T09:30:00Z');
  assert.equal(valueOf('datetime', t(serial(2024, 1, 15, 9, 30)), 'Asia/Kolkata'), '2024-01-15T09:30:00+05:30');
  // Google's custom zone of an unrecognized one: a fixed offset, east positive, every wall-clock time once.
  assert.equal(valueOf('datetime', t(serial(2024, 3, 31, 2, 30)), 'GMT-07:00'), '2024-03-31T02:30:00-07:00');
  assert.equal(valueOf('datetime', t(serial(2024, 1, 15, 9, 30)), 'GMT+05:45'), '2024-01-15T09:30:00+05:45');
  assert.equal(valueOf('string', s('x'), 'GMT-07:00'), 'x', 'a table in a custom zone reads without datetime fields');
  const gap = refusal(() => valueOf('datetime', t(serial(2024, 3, 31, 2, 30))), 'ROW_INVALID');
  assert.match(gap.message, /row 2, column "v": a time that does not exist/);
  const twice = refusal(() => valueOf('datetime', t(serial(2024, 10, 27, 2, 30))), 'ROW_INVALID');
  assert.match(twice.message, /occurs twice/);
});

test('refused cells: a row error naming the row and the column, never the value', T, () => {
  const cases = [
    ['int', n(1.5), 'safe range'],
    ['int', s('007'), 'safe integer'],
    ['int', b(true), 'not a number'],
    ['decimal', s('1,5'), 'not a decimal'],
    ['bool', n(1), 'not a checkbox'],
    ['bool', s('yes'), 'not a checkbox'],
    ['date', n(45352), 'not a date'],
    ['date', t(45352.5), 'time of day'],
    ['date', s('01.03.2024'), 'not a date'],
    ['datetime', s('2024-03-01 10:00'), 'offset'],
    ['string', n(7, '007'), 'format the column as plain text'],
    ['string', n(1.5, '1.5'), 'plain text'],
    ['string', b(false), 'not text'],
    ['string', d(45352), 'a date, not text'],
    ['string', e(), 'formula error'],
    ['int', e(), 'formula error'],
  ];
  for (const [type, cell, rule] of cases) {
    const error = refusal(() => valueOf(type, cell), 'ROW_INVALID');
    assert.match(error.message, /Data\/Events, tab "Events": row 2, column "v"/, JSON.stringify(cell));
    assert.ok(error.message.includes(rule), `${JSON.stringify(cell)}: ${error.message}`);
    for (const secret of ['007', '1,5', '01.03.2024', 'yes']) assert.ok(!error.message.includes(secret), error.message);
  }
});

test('rows.when first; empty rows skipped; blank and missing cells are null; a row without its key fails', T, () => {
  const fields = [ID, { name: 'year', type: 'int', public: true }, { name: 'ready', type: 'bool' }];
  const when = { when: { field: 'ready', equals: true } };
  const headers = ['id', 'year', 'ready'];
  const rows = [[s('a'), n(1788), b(true)], [s('b'), s('not a year'), b(false)], [], [s('c'), null, b(true)]];
  assert.deepEqual(rowsOf(deriveSheet(fields, sheetOf(headers, rows), { rows: when })), [
    { id: 'a', ready: true, year: 1788 },
    { id: 'c', ready: true, year: null },
  ]);
  // A row with values whose rule cell is empty is an error, not a row left out: the author did not decide.
  const undecided = refusal(
    () => deriveSheet(fields, sheetOf(headers, [...rows, [s('d')]]), { rows: when }),
    'ROW_INVALID',
  );
  assert.match(undecided.message, /row 6, column "ready": the row rule reads this column, and it is empty/);
  const bad = refusal(
    () => deriveSheet(fields, sheetOf(headers, [[s('a'), n(1), n(1)]]), { rows: when }),
    'ROW_INVALID',
  );
  assert.match(bad.message, /column "ready": the row rule reads this column/);
  const keyless = refusal(() => deriveSheet(fields, sheetOf(headers, [[null, n(1788)]])), 'ROW_INVALID');
  assert.match(keyless.message, /row 2, column "id": a required value is missing/);
});

test('a formula text that is empty is no value: an empty string is never produced', T, () => {
  const fields = [ID, { name: 'note', type: 'string', public: true }];
  assert.deepEqual(rowsOf(deriveSheet(fields, sheetOf(['id', 'note'], [[s('a'), s('')]]))), [{ id: 'a', note: null }]);
});

test('headers: duplicates name both letters, a renamed header gives the nearest, unknown ones are not read', T, () => {
  const fields = [ID, { name: 'title', type: 'string', public: true }];
  const twice = refusal(
    () => deriveSheet(fields, sheetOf(['id', 'title', 'x', 'title'], [[s('a')]])),
    'COLLECTION_HEADER',
  );
  assert.match(twice.message, /"title" in columns B and D/);
  const renamed = refusal(() => deriveSheet(fields, sheetOf(['id', 'Titel'], [[s('a')]])), 'COLLECTION_HEADER');
  assert.match(renamed.message, /no column "title" in the header row \(the nearest header is in column B\)$/);
  assert.ok(!renamed.message.includes('Titel'), 'no upstream header text in a report');
  const deleted = sheetOf(['private value', 'id'], [[s('a')]]);
  const hint = refusal(() => deriveSheet([ID, { name: 'title', type: 'string' }], deleted), 'COLLECTION_HEADER');
  assert.ok(!hint.message.includes('private value'), hint.message);
  const unknown = sheetOf(['id', 'Notes', 'title'], [[s('a'), s('private'), s('T')]], { read: [0, 2] });
  assert.deepEqual(rowsOf(deriveSheet(fields, unknown)), [{ id: 'a', title: 'T' }]);
  const { model, collection } = siteOf(fields);
  const raw = readTable(sheetTableBytes(unknown), 'sheet', columnRequests(model, collection));
  assert.deepEqual(raw.columns, ['id', 'title']);
  assert.ok(!new TextDecoder().decode(tableBytes(raw)).includes('private'));
});

test('a plugin reads the columns the requests name, localized ones by language, duplicates too', T, () => {
  const headers = ['ID', 'Title.en', 'Notes', 'Title.ka', 'Title.x1', 'ID', ''];
  const requests = [
    { column: 'ID', localized: false },
    { column: 'Title', localized: true },
  ];
  assert.deepEqual(sheetColumnIndexes(headers, requests), [0, 1, 3, 5]);
});

test('localized fields read Title.<language>; merged cells hold the value in the first cell only', T, () => {
  const fields = [ID, { name: 'title', type: 'string', localized: true, public: true }];
  const sheet = sheetOf(
    ['id', 'title.en', 'title.ka'],
    [
      [s('a'), s('Federation'), s('ფედერაცია')],
      [s('b'), null, null],
    ],
  );
  assert.deepEqual(rowsOf(deriveSheet(fields, sheet)), [
    { id: 'a', title: { en: 'Federation', ka: 'ფედერაცია' } },
    { id: 'b', title: null },
  ]);
});

test('the grid is the boundary: one row over the limit is refused, the last grid row is read', T, () => {
  const limits = { ...TABLE_LIMITS, maxRows: 3 };
  const fields = [ID];
  const rows = [[s('a')], [], [s('c')]];
  const read = deriveSheet(fields, sheetOf(['id'], rows, { gridRows: 4 }), { limits });
  assert.deepEqual(rowsOf(read), [{ id: 'a' }, { id: 'c' }]);
  const over = refusal(
    () => deriveSheet(fields, sheetOf(['id'], rows, { gridRows: 5 }), { limits }),
    'COLLECTION_TOO_LARGE',
  );
  assert.match(over.message, /grid has 5 rows, more than 4.*delete the unused rows/);
  const cells = refusal(
    () => deriveSheet(fields, sheetOf(['id'], rows, { gridRows: 4 }), { limits: { ...limits, maxCells: 3 } }),
    'COLLECTION_TOO_LARGE',
  );
  assert.match(cells.message, /4 cells in the columns read, more than 3/);
  const wide = sheetOf(['id'], rows, { gridRows: 4 });
  refusal(() => deriveSheet(fields, { ...wide, columns: 257 }, { limits }), 'COLLECTION_TOO_LARGE');
});

test('a damaged typed table is refused, never read as a short table', T, () => {
  const good = sheetOf(['id'], [[s('a')]]);
  const damaged = [
    { ...good, extra: 1 },
    { ...good, timeZone: '../x' },
    { ...good, data: [{ column: 0, cells: [{ kind: 'number', value: 1 }] }] },
    { ...good, data: [{ column: 0, cells: [s('a'), s('b')] }] },
    { ...good, data: [{ column: 3, cells: [] }] },
  ];
  for (const sheet of damaged) refusal(() => sheetTableBytes(sheet), 'INPUT_INVALID');
  const { model, collection } = siteOf([ID]);
  const unread = sheetTableBytes({ ...good, data: [] });
  refusal(() => readTable(unread, 'sheet', columnRequests(model, collection)), 'INPUT_INVALID');
});

test('equal rows from a JSON file and from a Sheet give one version ID, with two derivation records', T, () => {
  const fields = [
    ID,
    { name: 'year', type: 'int', public: true },
    { name: 'price', type: 'decimal', public: true },
    { name: 'ready', type: 'bool', public: true },
    { name: 'day', type: 'date', public: true },
    { name: 'at', type: 'datetime', public: true },
  ];
  const json = [
    { id: 'qld-1859', year: 1859, price: '12.5', ready: true, day: '1859-06-06', at: '2024-07-01T12:00:00+02:00' },
  ];
  const file = siteOf(fields, { path: 'data/events.json' });
  const fromJson = derive(
    readTable(bytes(JSON.stringify(json)), 'json', columnRequests(file.model, file.collection)),
    file.model,
    file.collection,
  );
  const headers = ['id', 'year', 'price', 'ready', 'day', 'at'];
  const cells = [s('qld-1859'), n(1859), n(12.5), b(true), d(serial(1859, 6, 6)), t(serial(2024, 7, 1, 12))];
  const fromSheet = deriveSheet(fields, sheetOf(headers, [cells]));
  assert.equal(fromSheet.version.id, fromJson.version.id);
  assert.notDeepEqual(fromSheet.derivation, fromJson.derivation);
});
