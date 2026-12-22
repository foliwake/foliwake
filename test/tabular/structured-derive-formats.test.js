// `derive` across the three table formats (structured-content.md §5.1, §5.4): the negative type matrix on CSV, JSON
// and JSONL, the one NFC rule, empty text in JSON, the normalized size limits at their boundaries, bounded reading,
// and cancellation every 1 000 rows.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHECKPOINT_ROWS,
  checkCollectionSite,
  COLLECTION_ENTITIES,
  columnRequests,
  derive,
  parseCollection,
  parseModel,
  readTable,
  TABLE_LIMITS,
} from '@foliwake/tabular-core';

const T = { timeout: 60_000 };
const bytes = (text) => new TextEncoder().encode(text);
const ID = { name: 'id', type: 'string', public: true };

function siteOf(fields, path) {
  const model = parseModel(
    'thing',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields, display: { label: 'id' } }),
  );
  const collection = parseCollection(
    'things',
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'thing',
      from: { path },
      rows: { acknowledge: 'every row of things is public' },
    }),
  );
  checkCollectionSite([model], [collection]);
  return { model, collection };
}

/** One row `{ id: "a", [name]: value }` in `format`; `csvText` is the CSV cell of the value. */
function fileOf(format, name, value, csvText) {
  if (format === 'csv') return `id,${name}\na,${csvText}\n`;
  const row = JSON.stringify({ id: 'a', [name]: value });
  return format === 'json' ? `[${row}]` : row;
}

function run(format, fields, text, limits = TABLE_LIMITS, options = {}) {
  const { model, collection } = siteOf(fields, `data/t.${format}`);
  const table = readTable(bytes(text), format, columnRequests(model, collection), limits, options);
  return derive(table, model, collection, options);
}

const rowsOf = (derived) => JSON.parse(JSON.stringify(derived.version.blobs.rows));
const FORMATS = ['csv', 'json', 'jsonl'];

// [field, JSON value, CSV text, rule]: a value of the wrong shape for its type in every format.
const REFUSED = [
  [{ name: 'v', type: 'int' }, 1.5, '1.5', 'safe integer'],
  [{ name: 'v', type: 'int', min: 2 }, 1, '1', 'below the minimum'],
  [{ name: 'v', type: 'decimal' }, 'x', 'x', 'not a decimal'],
  [{ name: 'v', type: 'bool' }, 'yes', 'yes', 'not a boolean'],
  [{ name: 'v', type: 'date' }, '20.12.2026', '20.12.2026', 'not a date'],
  [{ name: 'v', type: 'datetime' }, '2026-12-20T10:00', '2026-12-20T10:00', 'not a date-time'],
  [{ name: 'v', type: 'ref', collection: 'things' }, 'a b', 'a b', 'not a key'],
  [{ name: 'v', type: 'url' }, 'ftp://x', 'ftp://x', 'not a site path'],
  [{ name: 'v', type: 'string', enum: ['x'] }, 'y', 'y', 'not one of the values'],
  [{ name: 'v', type: 'string', maxLength: 2 }, 'abc', 'abc', 'more than 2 characters'],
];

test('the negative type matrix: each refusal in CSV, JSON and JSONL names row and column, not the value', T, () => {
  for (const [field, value, csvText, rule] of REFUSED) {
    const fields = [ID, field];
    for (const format of FORMATS) {
      const text = fileOf(format, 'v', value, csvText);
      assert.throws(
        () => run(format, fields, text),
        (error) => {
          assert.equal(error.code, 'ROW_INVALID', `${format} ${field.type}`);
          assert.match(error.message, /row [12], column "v"/);
          assert.ok(error.message.includes(rule), `${format} ${field.type}: ${error.message}`);
          return true;
        },
      );
    }
  }
});

test('one NFC rule: every cell is read in NFC, in all three formats, keys included', T, () => {
  const decomposed = 'Café';
  const fields = [
    ID,
    { name: 'v', type: 'string' },
    { name: 'j', type: 'json', acknowledgeSubtree: 'all of j is public' },
  ];
  for (const format of FORMATS) {
    const text =
      format === 'csv'
        ? `id,v,j\na,${decomposed},"{""${decomposed}"":1}"\n`
        : format === 'json'
          ? `[{"id":"a","v":"${decomposed}","j":{"${decomposed}":1}}]`
          : `{"id":"a","v":"${decomposed}","j":{"${decomposed}":1}}`;
    const [row] = rowsOf(run(format, fields, text));
    assert.equal(row.v, 'Café', format);
    assert.deepEqual(Object.keys(row.j), ['Café'], format);
  }
  const twice = '[{"id":"a","j":{"é":1,"é":2}}]';
  assert.throws(() => run('json', [ID, fields[2]], twice), { code: 'ROW_INVALID' }, 'a member twice after NFC');
});

test('an empty text is kept in JSON and JSONL; only an empty CSV cell is missing', T, () => {
  const fields = [ID, { name: 'v', type: 'string', required: true }];
  for (const format of ['json', 'jsonl']) {
    assert.deepEqual(rowsOf(run(format, fields, fileOf(format, 'v', '', ''))), [{ id: 'a', v: '' }], format);
  }
  assert.throws(() => run('csv', fields, 'id,v\na,\n'), /a required value is missing/);
  const optional = [ID, { name: 'v', type: 'string' }];
  assert.deepEqual(rowsOf(run('csv', optional, 'id,v\na,\n')), [{ id: 'a', v: null }]);
});

test('the entity limit at its boundary: 5 000 rows derive, 5 001 are refused', T, () => {
  const lines = (n) => `id\n${Array.from({ length: n }, (_, i) => `k${i}`).join('\n')}\n`;
  assert.equal(run('csv', [ID], lines(COLLECTION_ENTITIES)).version.record.count, COLLECTION_ENTITIES);
  assert.throws(() => run('csv', [ID], lines(COLLECTION_ENTITIES + 1)), { code: 'COLLECTION_TOO_LARGE' });
});

test('the 5 MiB of normalized rows at their boundary', T, () => {
  const fields = [ID, { name: 'v', type: 'string', maxLength: 65_536 }];
  // Each row {"id":"kNNNN","v":"<w>"} in canonical JSON: 100 rows sized to fit exactly, then a little over.
  const row = (i, size) => `k${String(i).padStart(4, '0')},${'w'.repeat(size)}`;
  const file = (size, n) => `id,v\n${Array.from({ length: n }, (_, i) => row(i, size)).join('\n')}\n`;
  const overhead = '{"id":"k0000","v":""}'.length + 1;
  const n = 100;
  const fits = Math.floor((5 * 1_048_576 - 1) / n) - overhead;
  assert.equal(run('csv', fields, file(fits, n)).version.record.count, n);
  assert.throws(() => run('csv', fields, file(fits + 1000, n)), { code: 'COLLECTION_TOO_LARGE' });
});

test('reading is bounded: many columns of many empty objects are refused before they are all held', T, () => {
  const fields = [ID, ...Array.from({ length: 60 }, (_, i) => ({ name: `f${i}`, type: 'string' }))];
  const text = `[${Array.from({ length: 50_000 }, () => '{}').join(',')}]`;
  const limits = { ...TABLE_LIMITS, maxTableBytes: 1_048_576 };
  const { model, collection } = siteOf(fields, 'data/t.json');
  assert.throws(() => readTable(bytes(text), 'json', columnRequests(model, collection), limits), {
    code: 'COLLECTION_TOO_LARGE',
  });
});

test('cancellation is checked every 1 000 rows, in reading and in deriving', T, () => {
  const text = `id\n${Array.from({ length: CHECKPOINT_ROWS * 3 }, (_, i) => `k${i}`).join('\n')}\n`;
  const aborted = AbortSignal.abort(new Error('cancelled'));
  assert.throws(() => run('csv', [ID], text, TABLE_LIMITS, { signal: aborted }), /cancelled/);
  const { model, collection } = siteOf([ID], 'data/t.csv');
  const table = readTable(bytes(text), 'csv', columnRequests(model, collection));
  const controller = new AbortController();
  let checks = 0;
  const signal = {
    throwIfAborted() {
      checks += 1;
      if (checks === 2) controller.abort(new Error('stopped'));
      controller.signal.throwIfAborted();
    },
  };
  assert.throws(() => derive(table, model, collection, { signal }), /stopped/);
});

/** A signal that aborts at its `at`-th check, and counts the checks. */
function abortingAt(at) {
  const controller = new AbortController();
  const signal = {
    checks: 0,
    throwIfAborted() {
      signal.checks += 1;
      if (signal.checks === at) controller.abort(new Error('cancelled mid-read'));
      controller.signal.throwIfAborted();
    },
  };
  return signal;
}

test('a read is cancelled in its middle, in every format, before the rest is parsed', T, () => {
  const n = CHECKPOINT_ROWS * 5;
  const files = {
    csv: `id\n${Array.from({ length: n }, (_, i) => `k${i}`).join('\n')}\n`,
    json: `[${Array.from({ length: n }, (_, i) => `{"id":"k${i}"}`).join(',')}]`,
    jsonl: `${Array.from({ length: n }, (_, i) => `{"id":"k${i}"}`).join('\n')}\n`,
  };
  for (const format of FORMATS) {
    const { model, collection } = siteOf([ID], `data/t.${format}`);
    const signal = abortingAt(3);
    assert.throws(
      () => readTable(bytes(files[format]), format, columnRequests(model, collection), TABLE_LIMITS, { signal }),
      /cancelled mid-read/,
      format,
    );
    assert.ok(signal.checks < 10, `${format}: stopped at the third checkpoint, not at the end`);
  }
});

test('a JSON array is refused at its row limit while it is traversed, and its own syntax is checked', T, () => {
  const { model, collection } = siteOf([ID], 'data/t.json');
  const requests = columnRequests(model, collection);
  const many = `[${Array.from({ length: 5_000 }, () => '{}').join(',')}`; // never closed: the limit comes first
  assert.throws(() => readTable(bytes(many), 'json', requests, { ...TABLE_LIMITS, maxRows: 10 }), {
    code: 'COLLECTION_TOO_LARGE',
  });
  for (const text of ['[{"id":"a"},]', '[{"id":"a"}] x', '[{"id":"a"} {"id":"b"}]', '{"id":"a"}', '[{"id":"a"']) {
    assert.throws(() => readTable(bytes(text), 'json', requests), { code: 'INPUT_INVALID' }, text);
  }
  const table = readTable(bytes(' [ {"id":"a"} , {"id":"b","x":[1,{"y":"]"}]} ] '), 'json', requests);
  assert.deepEqual(table.rows, [
    { at: 1, cells: ['"a"'] },
    { at: 2, cells: ['"b"'] },
  ]);
});
