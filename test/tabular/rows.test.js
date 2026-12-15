// Rows into records (@foliwake/tabular-core): typed columns from CSV text and JSON values, JSON projection,
// publicness on every row, the secret check before serialization, the CSV and JSONL parsers. No assertion prints
// a cell value: comparisons are booleans with rule-only diagnostics.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CsvParser, JsonlParser, JsonNumber, normalizeValue, RowProjector, TabularError } from '@foliwake/tabular-core';

import { acceptedPlansOf } from './fixtures.js';

const T = { timeout: 30_000 };

const column = (type, extra = {}) => ({ name: 'c', type, from: 'c', required: false, paths: null, ...extra });
const csv = (text) => ({ kind: 'csv', text });
const json = (value) => ({ kind: 'json', value });

function problem(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

test('typed columns: what each type accepts from CSV text and from JSON values', T, () => {
  const ok = (type, source, expected, extra) => {
    const value = normalizeValue(column(type, extra), source);
    assert.ok(JSON.stringify(value) === JSON.stringify(expected), `${type} from ${source.kind}`);
  };
  ok('string', csv('é'), 'é');
  ok('int', csv('-42'), -42);
  ok('int', json(new JsonNumber('7')), 7);
  ok('decimal', csv('01.50'), '01.50');
  ok('decimal', json('1.50'), '1.50');
  ok('bool', csv('1'), true);
  ok('bool', json(false), false);
  ok('date', csv('2024-02-29'), '2024-02-29');
  ok('datetime', json('2026-12-14T10:00:00Z'), '2026-12-14T10:00:00Z');
  ok('json', csv('{"mon":"9-18","x":1}'), { mon: '9-18' }, { paths: ['/mon'] });
  ok('json', json({ a: { b: new JsonNumber('1'), c: 2 }, d: 3 }), { a: { b: 1 } }, { paths: ['/a/b'] });
  ok('json', json([new JsonNumber('1.0'), new JsonNumber('2e0')]), [1, 2], { paths: null });
  ok('string', csv(''), null);
  ok('int', json(null), null);
});

test('typed columns refuse what does not parse, never make it empty, and name no value', T, () => {
  const refuses = (type, source, extra) => {
    const error = problem(() => normalizeValue(column(type, extra), source));
    assert.ok(error !== null, `${type} accepted a bad value`);
    assert.ok(!String(error.message).includes('SENTINEL'), 'a refusal names the value');
  };
  refuses('int', csv('1.5'));
  refuses('int', csv('9007199254740993'));
  refuses('int', json('1'));
  refuses('int', json(new JsonNumber('1.0')));
  refuses('int', json(new JsonNumber('9007199254740993')));
  refuses('int', json(7));
  refuses('decimal', csv('1e5'));
  refuses('decimal', json(new JsonNumber('1.50')));
  refuses('json', csv('null'), { paths: null, required: true });
  refuses('json', json(new JsonNumber('0.10000000000000000000001')), { paths: null });
  refuses('json', json([new JsonNumber('1e-400')]), { paths: null });
  refuses('json', json(new JsonNumber('-0')), { paths: null });
  refuses('json', csv('{"a":{"b":1}}'), { paths: ['/a'] });
  refuses('json', csv('{"a":1,"a":2}'), { paths: null });
  refuses('bool', csv('yes'));
  refuses('date', csv('2023-02-29'));
  refuses('datetime', csv('2026-12-14 10:00'));
  refuses('string', json(5));
  refuses('json', csv('{"SENTINEL":'));
  refuses('json', csv('-0'), { paths: null });
  refuses('json', csv(`${'['.repeat(17)}${']'.repeat(17)}`), { paths: null });
  refuses('string', csv('￿'));
  refuses('string', csv(''), { required: true });
});

async function projector(change, leaks = null) {
  return new RowProjector((await acceptedPlansOf(change))[0], leaks);
}

function csvRow(fields) {
  return { fieldCount: Object.keys(fields).length, get: (name) => csv(fields[name]) };
}

const STORE = {
  id: 's1',
  name: 'Alpha',
  lat: '41.7',
  lng: '44.8',
  hours: '{"mon":"9-18","tue":"x"}',
  is_public: 'true',
};

test(
  'publicness: a CSV predicate compares text, a JSON one the value; an acknowledgement takes every row',
  T,
  async () => {
    const p = await projector();
    assert.ok(p.project(csvRow(STORE), 1) !== null, 'a public row was dropped');
    assert.ok(p.project(csvRow({ ...STORE, is_public: 'false' }), 2) === null, 'a private row was kept');
    assert.ok(p.project(csvRow({ ...STORE, is_public: undefined }), 3) === null, 'a row without the column was kept');
    const jsonRow = (value) => ({ fieldCount: 2, get: (name) => json({ id: 's1', is_public: value }[name]) });
    const strict = await projector((d) => ({ ...d, public: { when: { column: 'is_public', equals: true } } }));
    assert.ok(strict.project(jsonRow(true), 1) !== null, 'a JSON true was not public');
    assert.ok(strict.project(jsonRow('true'), 2) === null, 'a JSON string matched a boolean');
    const all = await projector((d) => ({ ...d, public: { acknowledge: 'every row of stores is public' } }));
    assert.ok(all.project(csvRow({ ...STORE, is_public: 'false' }), 1) !== null, 'an acknowledged row was dropped');
  },
);

test('a record: the key and the canonical row of the exported columns only', T, async () => {
  const record = (await projector()).project(csvRow(STORE), 1);
  assert.ok(new TextDecoder().decode(record.key) === 's1', 'the key');
  const row = new TextDecoder().decode(record.row);
  assert.ok(row === '{"hours":{"mon":"9-18"},"id":"s1","lat":"41.7","lng":"44.8","name":"Alpha"}', 'the row');
  assert.ok(!row.includes('is_public') && !row.includes('tue'), 'an unauthorized value reached the row');
});

test(
  'P6: a credential value anywhere in a row refuses it, before serialization, naming row and column only',
  T,
  async () => {
    const SECRET = 'TOKEN-ABCDEFGH-1234';
    const leaks = (text) => text.includes(SECRET);
    const p = await projector((d) => d, leaks);
    for (const fields of [
      { ...STORE, name: `x${SECRET}y` },
      { ...STORE, hours: `{"mon":"${SECRET}"}` },
    ]) {
      const error = problem(() => p.project(csvRow(fields), 9));
      assert.ok(error instanceof TabularError && error.code === 'SECRET_IN_ROW', 'the secret was not found');
      assert.ok(/row 9: column "(name|hours)"/.test(error.message) && !error.message.includes(SECRET), 'the message');
    }
    const keyLeak = await projector(
      (d) => ({
        ...d,
        columns: [
          ...d.columns.slice(0, 4),
          { name: 'hours', type: 'json', acknowledgeSubtree: 'all of hours is public' },
        ],
      }),
      leaks,
    );
    const error = problem(() => keyLeak.project(csvRow({ ...STORE, hours: `{"${SECRET}":1}` }), 3));
    assert.ok(error?.code === 'SECRET_IN_ROW', 'a secret in an object key was not found');
    assert.ok(p.project(csvRow({ ...STORE, is_public: 'true' }), 4) !== null, 'a clean row was refused');
  },
);

test('row limits: fields per row and the normalized row size', T, async () => {
  const p = await projector();
  const wide = { fieldCount: 257, get: (name) => csv(STORE[name]) };
  assert.ok(problem(() => p.project(wide, 1))?.code === 'ROW_INVALID', 'a row of 257 fields');
  const big = { ...STORE, name: 'n'.repeat(60_000), hours: `{"mon":"${'h'.repeat(10_000)}"}` };
  assert.ok(/over 65536 bytes/.test(problem(() => p.project(csvRow(big), 1))?.message ?? ''), 'a 70 KB row');
});

/** Parses `text` fed in pieces of `size` characters. */
function feed(parser, text, size) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(...parser.push(text.slice(i, i + size)));
  out.push(...parser.end());
  return out;
}

test('CSV: quotes, doubled quotes, line breaks in fields, CRLF, a byte order mark, any chunking', T, () => {
  const text = '﻿a,b\r\n"x,1","say ""hi"""\n"line\nbreak",\n';
  const whole = JSON.stringify(feed(new CsvParser(), text, text.length));
  assert.ok(
    whole ===
      JSON.stringify([
        ['a', 'b'],
        ['x,1', 'say "hi"'],
        ['line\nbreak', ''],
      ]),
    'records',
  );
  for (const size of [1, 2, 3, 7])
    assert.ok(JSON.stringify(feed(new CsvParser(), text, size)) === whole, `chunks ${size}`);
  assert.ok(JSON.stringify(feed(new CsvParser(';'), 'a;b\n1;2', 1)) === '[["a","b"],["1","2"]]', 'semicolons');
  for (const bad of ['"open', 'a"b\n', '"a"b\n', 'a\rb\n']) {
    const error = problem(() => feed(new CsvParser(), bad, 1));
    assert.ok(error?.code === 'INPUT_INVALID' && /^CSV record 1: /.test(error.message), 'a broken record');
  }
});

test('JSONL: objects per line, CRLF, a final line break, any chunking; refusals name the line only', T, () => {
  const text = '{"a":1}\r\n{"a":2.50}\n{"a":3}\n';
  const values = (size) =>
    feed(new JsonlParser(), text, size)
      .map((o) => o.a.source)
      .join();
  for (const size of [text.length, 1, 5]) assert.ok(values(size) === '1,2.50,3', `numbers as written, chunks ${size}`);
  const cases = [
    ['{"SENTINEL": }', /line 1: not JSON/],
    ['[1]', /line 1: not an object/],
    ['{"a":1}\n\n{"a":2}', /line 2: an empty line/],
    ['{"is_public":"false","is_public":"true"}', /a member name appears twice/],
    ['{"a":{"b":1,"\\u0062":2}}', /a member name appears twice/],
    [`{${Array.from({ length: 257 }, (_, i) => `"f${i}":1`).join(',')}}`, /more than 256 fields/],
    [`{"a":"${'x'.repeat(70_000)}"}`, /a field over 65536 bytes/],
  ];
  for (const [bad, rule] of cases) {
    const error = problem(() => feed(new JsonlParser(), bad, 3));
    const named = error?.code === 'INPUT_INVALID' && rule.test(error.message);
    assert.ok(named && !error.message.includes('SENTINEL') && !error.message.includes('is_public'), 'refusal');
  }
});

test('CSV fields are held to the field limit while they are read, used or not', T, () => {
  const wide = `a,b\n1,${'y'.repeat(70_000)}\n`;
  const error = problem(() => feed(new CsvParser(), wide, 4096));
  assert.ok(error?.code === 'INPUT_INVALID' && /record 2: a field over 65536 bytes/.test(error.message), 'field');
});

test('JSON projection writes no prototype; one row never changes another', T, async () => {
  const hours = (d) => ({
    ...d,
    columns: [...d.columns.slice(0, 4), { name: 'hours', type: 'json', paths: ['/__proto__/polluted', '/mon'] }],
  });
  const p = await projector(hours);
  const record = p.project(csvRow({ ...STORE, hours: '{"__proto__":{"polluted":"yes"},"mon":"9"}' }), 1);
  assert.ok(new TextDecoder().decode(record.row).includes('"__proto__":{"polluted":"yes"}'), 'the member is kept');
  assert.ok({}.polluted === undefined && Object.prototype.polluted === undefined, 'a prototype was written');
});

test('limits do not depend on delimiters, line ends or chunking', T, () => {
  const exact = 'y'.repeat(65_536);
  for (const text of [`a,b\n1,${exact}`, `a,b\n${exact},1\n`, `a,b\r\n1,${exact}\r\n`, `a,b\n"${exact}",1\n`]) {
    assert.ok(feed(new CsvParser(), text, 1000).length === 2, 'a field of exactly 65 536 bytes');
  }
  // A line of exactly 16 MiB: 255 fields under the field limit, the last one filling the rest.
  const fields = Array.from({ length: 255 }, (_, i) => `"f${String(i).padStart(3, '0')}":"${'z'.repeat(65_530)}"`);
  const prefix = `{${fields.join(',')},"last":"`;
  const line = `${prefix}${'z'.repeat(16 * 1_048_576 - prefix.length - 2)}"}`;
  const crlf = `${line}\r\n`;
  for (const split of [crlf.length - 2, crlf.length - 1, crlf.length]) {
    const parser = new JsonlParser();
    const parts = [crlf.slice(0, split), crlf.slice(split)];
    const error = problem(() => parts.flatMap((part) => parser.push(part)).concat(parser.end()));
    assert.ok(error === null, `split ${split}: the line limit depends on where CRLF is split`);
  }
  for (const root of ['5', '[1,2]', '"text"']) {
    const error = problem(() => feed(new JsonlParser(), root, 2));
    assert.ok(error?.code === 'INPUT_INVALID' && /not an object/.test(error.message), 'a root that is not an object');
  }
});

test('P6 reads null too: a matcher sees every scalar spelling', T, async () => {
  const seen = new Set();
  const p = await projector(
    (d) => d,
    (text) => (seen.add(text), false),
  );
  p.project(csvRow({ ...STORE, name: undefined }), 1);
  assert.ok(seen.has('null'), 'null was not checked');
});

test('JSON text: unbalanced and deep input is refused while it is scanned; CSV json null is null', T, () => {
  const unbalanced = `{"a":${'}'.repeat(40)}${'{"b":'.repeat(40)}1${'}'.repeat(40)}}`;
  for (const bad of [unbalanced, `{"a":${'['.repeat(30)}${']'.repeat(30)}}`, '{"a":[1}}']) {
    const error = problem(() => feed(new JsonlParser(), bad, 7));
    assert.ok(error?.code === 'INPUT_INVALID' && /not JSON|nested deeper/.test(error.message), 'controlled refusal');
  }
  const value = normalizeValue(column('json', { paths: ['/a'] }), csv('null'));
  assert.ok(value === null, 'a CSV json null is null, as in JSONL');
});

test('a copy of an accepted plan is not accepted', T, async () => {
  const [plan] = await acceptedPlansOf();
  const error = problem(() => new RowProjector({ ...plan }, null));
  assert.ok(error?.code === 'SCHEMA_NOT_ACCEPTED', 'a structural copy projected rows');
  assert.ok(Object.isFrozen(plan.meta.columns[0]) && Object.isFrozen(plan.dataset.columns[0]), 'deeply frozen');
});

test('one byte order mark: the CSV parser removes one, a second stays in the header', T, () => {
  const header = (text) => feed(new CsvParser(), text, 3)[0][0];
  assert.ok(header('a,b\n') === 'a' && header('\ufeffa,b\n') === 'a', 'zero or one mark');
  assert.ok(header('\ufeff\ufeffa,b\n') === '\ufeffa', 'a second mark is part of the name');
});
