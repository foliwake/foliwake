// Table files and `derive` (docs/contracts/structured-content.md §5.1, §5.4): a CSV, JSON or JSONL file read into a
// raw table with only the columns a collection maps, then normalized under the rules of a model. Every type rule of
// the typed columns, on each format; refusals name the row and the column, never a value.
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
  tableBytes,
  tableDigest,
  TABLE_LIMITS,
} from '@foliwake/tabular-core';

const T = { timeout: 30_000 };
const bytes = (text) => new TextEncoder().encode(text);

/** A model with `fields`, keyed by `id` unless `key` is null, and a collection reading `path` with `extra`. */
function siteOf(fields, { key = 'id', path = 'data/t.csv', extra = {}, rows } = {}) {
  const modelJson = { schema: 'foliwake-model/1', fields, ...(key === null ? {} : { key }) };
  const rule = rows ?? { acknowledge: 'every row of things is public' };
  const collectionJson = { schema: 'foliwake-collection/1', model: 'thing', from: { path }, rows: rule, ...extra };
  const model = parseModel('thing', JSON.stringify(modelJson));
  const collection = parseCollection('things', JSON.stringify(collectionJson));
  checkCollectionSite([model], [collection]);
  return { model, collection };
}

const ID = { name: 'id', type: 'string', public: true };

function deriveText(text, format, fields, options = {}) {
  const { model, collection } = siteOf(fields, { path: `data/t.${format}`, ...options });
  const table = readTable(bytes(text), format, columnRequests(model, collection));
  return derive(table, model, collection);
}

function rowsOf(text, format, fields, options) {
  return JSON.parse(JSON.stringify(deriveText(text, format, fields, options).version.blobs.rows));
}

function refusal(text, format, fields, options) {
  try {
    deriveText(text, format, fields, options);
  } catch (error) {
    return error;
  }
  assert.fail('expected a refusal');
}

const TYPED = [
  ID,
  { name: 'n', type: 'int' },
  { name: 'd', type: 'decimal' },
  { name: 'b', type: 'bool' },
  { name: 'day', type: 'date' },
  { name: 'at', type: 'datetime' },
  { name: 'j', type: 'json', acknowledgeSubtree: 'all of j is public' },
  { name: 'm', type: 'markdown' },
];

test('one row of every type gives one value per field, equal from CSV, JSON and JSONL', T, () => {
  const csv = 'id,n,d,b,day,at,j,m\na,12,2.80,true,2026-12-20,2026-12-20T10:00:00+04:00,"{""k"":1}",**x**\n';
  const row = {
    id: 'a',
    n: 12,
    d: '2.80',
    b: true,
    day: '2026-12-20',
    at: '2026-12-20T10:00:00+04:00',
    j: '{"k":1}',
    m: '**x**',
  };
  const json = JSON.stringify([{ ...row, j: { k: 1 } }]);
  const expected = [{ ...row, j: { k: 1 } }];
  assert.deepEqual(rowsOf(csv, 'csv', TYPED), expected);
  assert.deepEqual(rowsOf(json, 'json', TYPED), expected);
  assert.deepEqual(rowsOf(JSON.stringify({ ...row, j: { k: 1 } }), 'jsonl', TYPED), expected);
  const ids = ['csv', 'json'].map((f) => deriveText(f === 'csv' ? csv : json, f, TYPED).version.id);
  assert.equal(ids[0], ids[1], 'equal rows under equal rules give one version, whatever the format');
});

test('type rules: a value that does not fit is a row error naming the row and the column, never the value', T, () => {
  const cases = [
    ['csv', 'n', 'id,n\na,1.5\n', 'not a safe integer'],
    ['csv', 'n', 'id,n\na,9007199254740993\n', 'not a safe integer'],
    ['json', 'n', '[{"id":"a","n":"12"}]', 'not an integer'],
    ['csv', 'd', 'id,d\na,"1,5"\n', 'not a decimal'],
    ['json', 'd', '[{"id":"a","d":2.8}]', 'not decimal text'],
    ['csv', 'b', 'id,b\na,yes\n', 'not a boolean'],
    ['jsonl', 'b', '{"id":"a","b":"true"}', 'not a boolean'],
    ['csv', 'day', 'id,day\na,20.12.2026\n', 'not a date'],
    ['csv', 'at', 'id,at\na,2026-12-20T10:00:00\n', 'not a date-time with an offset'],
    ['csv', 'j', 'id,j\na,{bad\n', 'not JSON'],
  ];
  for (const [format, name, text, rule] of cases) {
    const error = refusal(text, format, [ID, TYPED.find((f) => f.name === name)]);
    assert.equal(error.code, 'ROW_INVALID', text);
    assert.match(error.message, new RegExp(`row [12], column "${name}"`), text);
    assert.ok(error.message.includes(rule), `${text}: ${error.message}`);
    assert.ok(!error.message.includes('20.12') && !error.message.includes('yes'), 'no value in the message');
  }
});

test('a missing value is null; required refuses it; the key is required and trimmed', T, () => {
  const fields = [ID, { name: 'title', type: 'string', required: true }, { name: 'note', type: 'string' }];
  assert.deepEqual(rowsOf('id,title,note\n a ,T,\n', 'csv', fields), [{ id: 'a', title: 'T', note: null }]);
  assert.match(refusal('id,title,note\na,,x\n', 'csv', fields).message, /row 2, column "title": a required value/);
  assert.match(refusal('id,title,note\n,T,x\n', 'csv', fields).message, /column "id": a required value/);
  assert.match(refusal('[{"id":"a b","title":"T"}]', 'json', fields).message, /column "id": not a key/);
});

test('empty rows are skipped; rows.when is read first, a row it leaves out is never checked', T, () => {
  const fields = [ID, { name: 'n', type: 'int', required: true }, { name: 'ready', type: 'bool' }];
  const rows = { when: { field: 'ready', equals: true } };
  const text = 'id,n,ready\na,1,true\n,,\nb,not a number,false\n';
  assert.deepEqual(rowsOf(text, 'csv', fields, { rows }), [{ id: 'a', n: 1, ready: true }]);
  assert.match(refusal('id,n,ready\na,1,maybe\n', 'csv', fields, { rows }).message, /row 2, column "ready"/);
});

test('rows.when on a row with values: an empty or missing predicate is a row error in CSV and JSON', T, () => {
  const fields = [ID, { name: 'n', type: 'int' }, { name: 'ready', type: 'bool' }];
  const rows = { when: { field: 'ready', equals: true } };
  const empty = /column "ready": the row rule reads this column, and it is empty/;
  // CSV: an empty predicate cell on a populated row; a wholly empty row is still skipped.
  assert.match(refusal('id,n,ready\na,1,\n', 'csv', fields, { rows }).message, empty);
  assert.deepEqual(rowsOf('id,n,ready\na,1,true\n,,\n', 'csv', fields, { rows }), [{ id: 'a', n: 1, ready: true }]);
  // JSON: a missing member and a null predicate on a populated row.
  assert.match(refusal('[{"id":"a","n":1}]', 'json', fields, { rows }).message, empty);
  assert.match(refusal('[{"id":"a","n":1,"ready":null}]', 'json', fields, { rows }).message, empty);
  // An explicit false leaves the row out, unchecked.
  assert.deepEqual(rowsOf('[{"id":"a","n":"x","ready":false}]', 'json', fields, { rows }), []);
});

test('value checks: maxLength (200 by default), enum, pattern, min and max', T, () => {
  const fields = [
    { ...ID, pattern: '^[a-z]+$' },
    { name: 's', type: 'string', maxLength: 3 },
    { name: 'e', type: 'string', enum: ['x', 'y'] },
    { name: 'n', type: 'int', min: 1, max: 9 },
    { name: 'long', type: 'string' },
  ];
  const ok = 'id,s,e,n,long\nab,abc,x,9,\n';
  assert.equal(rowsOf(ok, 'csv', fields).length, 1);
  const header = 'id,s,e,n,long\n';
  const cases = [
    ['a1,a,x,1,', 'does not match the pattern'],
    ['a,abcd,x,1,', 'more than 3 characters'],
    ['a,a,z,1,', 'not one of the values'],
    ['a,a,x,0,', 'below the minimum'],
    ['a,a,x,10,', 'above the maximum'],
    [`a,a,x,1,${'w'.repeat(201)}`, 'more than 200 characters'],
  ];
  for (const [row, rule] of cases) assert.ok(refusal(`${header}${row}\n`, 'csv', fields).message.includes(rule), row);
});

test('ref, url and file values', T, () => {
  const fields = [ID, { name: 'u', type: 'url' }, { name: 'f', type: 'file' }];
  const text = 'id,u,f\na,/x,pictures/a.png\nb,https://example.org/y,\n';
  assert.deepEqual(rowsOf(text, 'csv', fields), [
    { id: 'a', u: '/x', f: 'pictures/a.png' },
    { id: 'b', u: 'https://example.org/y', f: null },
  ]);
  assert.match(refusal('id,u\na,http://example.org\n', 'csv', fields.slice(0, 2)).message, /not a site path/);
});

test('url values: no protocol-relative address and no backslash', T, () => {
  const fields = [ID, { name: 'u', type: 'url' }];
  for (const url of ['//elsewhere.example/x', '/a\\b']) {
    const json = JSON.stringify([{ id: 'a', u: url }]);
    assert.match(refusal(json, 'json', fields).message, /not a site path/, url);
  }
});

test('file values: relative paths; an SVG only from site code (structured-content §5.3)', T, () => {
  const beside = [ID, { name: 'f', type: 'file' }];
  const code = [ID, { name: 'f', type: 'file', kinds: ['image'], from: 'code' }];
  for (const value of ['/abs.png', '../up.png', 'a/../b.png', 'a//b.png', '.hidden.png', 'asset:x', 'a\\b.png']) {
    const json = JSON.stringify([{ id: 'a', f: value }]);
    assert.match(refusal(json, 'json', beside).message, /not a relative file path/, value);
  }
  const svg = refusal('id,f\na,pictures/a.svg\n', 'csv', beside);
  assert.equal(svg.code, 'ROW_INVALID');
  assert.match(svg.message, /SVG picture ships with the site code/);
  assert.doesNotMatch(svg.message, /pictures\/a\.svg/, 'no value in the report');
  assert.deepEqual(rowsOf('id,f\na,xa/1.1.svg\n', 'csv', code), [{ id: 'a', f: 'xa/1.1.svg' }]);
  assert.match(refusal('id,f\na,xa/1.1.txt\n', 'csv', code).message, /not a picture of site code/);
});

test('localized fields: CSV columns per language, a JSON object of languages', T, () => {
  const fields = [ID, { name: 'title', type: 'string', localized: true, required: true }];
  const csv = 'id,title.en,title.ka,other\na,Hello,,x\n';
  assert.deepEqual(rowsOf(csv, 'csv', fields), [{ id: 'a', title: { en: 'Hello' } }]);
  assert.deepEqual(rowsOf('[{"id":"a","title":{"ka":"Gamarjoba","en":"Hi"}}]', 'json', fields), [
    { id: 'a', title: { en: 'Hi', ka: 'Gamarjoba' } },
  ]);
  assert.match(refusal('[{"id":"a","title":"Hi"}]', 'json', fields).message, /object of language/);
});

test('JSON pointers and members a mapping names; other members are never read', T, () => {
  const fields = [ID, { name: 'name', type: 'string' }];
  const extra = { fields: { name: '/properties/name' } };
  const json = '[{"id":"a","properties":{"name":"Sydney","secret":"s"},"other":1}]';
  const { model, collection } = siteOf(fields, { path: 'data/t.json', extra });
  const table = readTable(bytes(json), 'json', columnRequests(model, collection));
  assert.deepEqual(table.columns, ['/properties/name', 'id']);
  assert.ok(!new TextDecoder().decode(tableBytes(table)).includes('secret'), 'an unmapped member is not kept');
  assert.deepEqual(JSON.parse(JSON.stringify(derive(table, model, collection).version.blobs.rows)), [
    { id: 'a', name: 'Sydney' },
  ]);
});

test('CSV headers: unmapped columns are not kept; a mapped header missing or doubled is COLLECTION_HEADER', T, () => {
  const fields = [ID, { name: 'title', type: 'string' }];
  const { model, collection } = siteOf(fields, { extra: { fields: { title: 'Title' } } });
  const requests = columnRequests(model, collection);
  const table = readTable(bytes('id,Title,Secret\na,T,s\n'), 'csv', requests);
  assert.deepEqual(table.headers, ['id', 'Title', 'Secret']);
  assert.deepEqual(table.columns, ['id', 'Title']);
  assert.deepEqual(table.rows, [{ at: 2, cells: ['a', 'T'] }]);
  for (const text of ['id,Name\na,T\n', 'id,Title,Title\na,T,U\n']) {
    assert.throws(() => readTable(bytes(text), 'csv', requests), { code: 'COLLECTION_HEADER' });
  }
});

test('a column the stored table lacks needs a sync; a stored table reads back equal', T, () => {
  const live = siteOf([ID]);
  const waiting = siteOf([ID, { name: 'title', type: 'string' }]);
  const table = readTable(bytes('id,title\na,T\n'), 'csv', columnRequests(live.model, live.collection));
  assert.throws(() => derive(table, waiting.model, waiting.collection), { code: 'COLLECTION_NEEDS_SYNC' });
  const stored = parseRawTable(tableBytes(table));
  assert.deepEqual(stored, table);
  assert.equal(tableDigest(stored), tableDigest(table));
  assert.throws(() => parseRawTable(bytes('{"schema":"collection-table/1"}')), { code: 'INPUT_INVALID' });
});

test('two keys of one scope that differ only in case collide, naming both rows', T, () => {
  const error = refusal('id\nAbc\nx\nabc\n', 'csv', [ID]);
  assert.equal(error.code, 'COLLECTION_KEY_DUPLICATE');
  assert.match(error.message, /rows 2 and 4/);
  const scoped = [ID, { name: 'country', type: 'string' }];
  const scope = { scope: { field: 'country', page: 'country' } };
  assert.equal(rowsOf('id,country\na,ge\na,de\n', 'csv', scoped, { extra: scope }).length, 2, 'two scopes, one key');
  assert.match(refusal('id,country\na,\n', 'csv', scoped, { extra: scope }).message, /the scope is missing/);
});

test('limits are enforced while reading: bytes, rows, and the bytes the read columns keep', T, () => {
  const { model, collection } = siteOf([ID]);
  const requests = columnRequests(model, collection);
  const text = 'id\na\nb\nc\n';
  const limits = (change) => ({ ...TABLE_LIMITS, ...change });
  assert.throws(() => readTable(bytes(text), 'csv', requests, limits({ maxBytes: 4 })), {
    code: 'COLLECTION_TOO_LARGE',
  });
  assert.throws(() => readTable(bytes(text), 'csv', requests, limits({ maxRows: 2 })), {
    code: 'COLLECTION_TOO_LARGE',
  });
  assert.throws(() => readTable(bytes(text), 'csv', requests, limits({ maxTableBytes: 40 })), {
    code: 'COLLECTION_TOO_LARGE',
  });
});

test('files that are not tables of their format are refused with the rule, never repaired', T, () => {
  const { model, collection } = siteOf([ID]);
  const requests = columnRequests(model, collection);
  assert.throws(() => readTable(bytes('{"id":"a"}'), 'json', requests), /array of objects/);
  assert.throws(() => readTable(bytes('[1]'), 'json', requests), /item 1 is not an object/);
  assert.throws(() => readTable(bytes('[{"id":"a","id":"b"}]'), 'json', requests), { code: 'INPUT_INVALID' });
  assert.throws(() => readTable(bytes('id,x\na\n'), 'csv', requests), /row 2 has 1 fields/);
  assert.throws(() => readTable(new Uint8Array([0xff, 0xfe]), 'csv', requests), /not UTF-8/);
  assert.throws(() => readTable(bytes('{"id":"a"}\n[]\n'), 'jsonl', requests), /JSONL line 2/);
});

test('a deep JSON value is refused (structured-content §5.1 negative test)', T, () => {
  const fields = [ID, { name: 'j', type: 'json', acknowledgeSubtree: 'all of j is public' }];
  const deep = `${'['.repeat(40)}${']'.repeat(40)}`;
  assert.throws(() => deriveText(`[{"id":"a","j":${deep}}]`, 'json', fields), { code: 'INPUT_INVALID' });
  const jsonl = `{"id":"a","j":${deep}}`;
  assert.throws(() => deriveText(jsonl, 'jsonl', fields), { code: 'INPUT_INVALID' });
});
