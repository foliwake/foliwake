// The dataset document and the public-projection policy (@foliwake/tabular-core, design §2.1 and §3): every rule
// refuses with SOURCE_CONFIG_INVALID (or SCHEMA_NOT_ACCEPTED) and a JSON path, before any row is read.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  fileEntry,
  looksPersonal,
  parseDatasetDocument,
  planDataset,
  acceptedPlans,
  schemaDigest,
} from '@foliwake/tabular-core';

import { documentText } from './fixtures.js';

const T = { timeout: 30_000 };

function plan(change) {
  const document = parseDatasetDocument(documentText(change));
  return planDataset(document.datasets[0]);
}

function refused(run, pattern, code = 'SOURCE_CONFIG_INVALID') {
  assert.throws(run, (error) => error.code === code && pattern.test(error.message));
}

test('a valid document plans each file: exported columns, key components, meta', T, () => {
  const [stores, near] = plan();
  assert.deepEqual(
    stores.columns.map((c) => c.name),
    ['id', 'name', 'lat', 'lng', 'hours'],
  );
  assert.deepEqual(stores.meta.key, [{ name: 'id', type: 'string' }]);
  assert.equal(near.meta.key[0].type, 'geo');
  assert.equal(near.meta.key[0].name, 'cell');
  assert.equal(fileEntry(parseDatasetDocument(documentText()), 'stores-near').file.tag, 'stores-near/1');
});

test('the shape is strict: unknown fields, types, names, lists, sizes', T, () => {
  refused(() => parseDatasetDocument('{'), /not JSON/);
  refused(
    () => parseDatasetDocument(documentText((d) => ({ ...d, extra: 1 }))),
    /datasets\[0\]: unknown field "extra"/,
  );
  refused(() => parseDatasetDocument(documentText((d) => ({ ...d, name: 'Stores' }))), /datasets\[0\]\.name/);
  refused(() => parseDatasetDocument(documentText((d) => ({ ...d, public: undefined }))), /missing field "public"/);
  refused(
    () => parseDatasetDocument(documentText((d) => ({ ...d, columns: [...d.columns, { name: 'id', type: 'int' }] }))),
    /"id" appears twice/,
  );
  refused(() => parseDatasetDocument(`{"datasets":[],"x":"${'y'.repeat(70_000)}"}`), /over 64 KiB/);
  const twice = (d) => ({ ...d, files: [d.files[0], { ...d.files[1], name: 'stores' }] });
  refused(() => parseDatasetDocument(documentText(twice)), /files: "stores" appears twice/);
  const pages = (d) => ({ ...d, pages: { path: '/x' } });
  refused(() => parseDatasetDocument(documentText(pages)), /pages: pages from rows are not supported yet/);
  const bytes = (d) => ({ ...d, files: [{ ...d.files[0], payload: 'bytes' }] });
  refused(() => parseDatasetDocument(documentText(bytes)), /bytes payload is written by an application builder/);
});

test('P2: publicness is a predicate or the exact acknowledgement', T, () => {
  const ack = (text) => (d) => ({ ...d, public: { acknowledge: text } });
  assert.equal(plan(ack('every row of stores is public')).length, 2);
  refused(() => plan(ack('all public')), /must be "every row of stores is public"/);
  refused(() => plan((d) => ({ ...d, public: { when: { column: 'x', equals: [1] } } })), /equals/);
  refused(() => plan((d) => ({ ...d, public: {} })), /missing field "when"/);
});

test('P3: a json column names its paths or acknowledges the whole value', T, () => {
  const hours = (column) => (d) => ({
    ...d,
    columns: [...d.columns.slice(0, 4), { name: 'hours', type: 'json', ...column }],
  });
  refused(() => plan(hours({})), /exactly one of "paths" or "acknowledgeSubtree"/);
  refused(() => plan(hours({ acknowledgeSubtree: 'yes' })), /must be "all of hours is public"/);
  refused(() => plan(hours({ paths: ['mon'] })), /JSON pointer/);
  assert.equal(plan(hours({ acknowledgeSubtree: 'all of hours is public' }))[0].columns[4].paths, null);
  refused(
    () => plan((d) => ({ ...d, columns: [{ name: 'id', type: 'string', paths: ['/a'] }] })),
    /only a json column/,
  );
});

test('P1: every key part, geo input and file column is an authorized column of the file', T, () => {
  const key = (k) => (d) => ({ ...d, files: [{ ...d.files[0], key: k }] });
  refused(() => plan(key(['secret_id'])), /"secret_id" is not an authorized column/);
  refused(() => plan(key([{ column: 'lat', as: 'u64' }])), /u64 key part cannot come from decimal/);
  refused(() => plan(key(['lat'])), /a decimal column cannot be a key part/);
  refused(() => plan(key([{ geo: ['name', 'lng'], bits: 28 }, 'id'])), /geo input "name" must be decimal/);
  refused(() => plan(key([{ geo: ['lat', 'lng'], bits: 28, name: 'id' }])), /geo cell name "id" is a column/);
  const narrowed = (d) => ({ ...d, files: [{ ...d.files[0], columns: ['name'] }] });
  refused(() => plan(narrowed), /"id" is not a column of this file/);
  const unknownColumn = (d) => ({ ...d, files: [{ ...d.files[0], columns: ['id', 'email'] }] });
  refused(() => plan(unknownColumn), /"email" is not an authorized column/);
  const markdown = (d) => ({ ...d, columns: [...d.columns, { name: 'body', type: 'markdown' }] });
  assert.ok(!plan(markdown)[0].columns.some((c) => c.name === 'body'), 'markdown is never a file column');
  const tooMany = (d) => ({
    ...d,
    columns: [
      ...d.columns.slice(0, 4),
      { name: 'hours', type: 'json', paths: Array.from({ length: 61 }, (_, i) => `/p${i}`) },
    ],
  });
  refused(() => plan(tooMany), /65 authorized columns and JSON paths, at most 64/);
});

test('P4: personal-looking names are refused on source, renamed and path names unless acknowledged', T, () => {
  assert.ok(looksPersonal('email') && looksPersonal('customerEmail') && looksPersonal('first_name'));
  assert.ok(looksPersonal('Phone') && looksPersonal('birth_date') && looksPersonal('ip'));
  assert.ok(!looksPersonal('city') && !looksPersonal('zip_area') && !looksPersonal('cell'));
  const column = (c) => (d) => ({ ...d, columns: [...d.columns, c] });
  refused(
    () => plan(column({ name: 'contact', type: 'string', from: 'owner_email' })),
    /"owner_email" looks like personal data/,
  );
  refused(() => plan(column({ name: 'phone', type: 'string', from: 'x' })), /"phone" looks like personal data/);
  refused(
    () => plan(column({ name: 'meta', type: 'json', paths: ['/owner/email'] })),
    /"email" looks like personal data/,
  );
  const acknowledged = (d) => ({ ...column({ name: 'phone', type: 'string' })(d), acknowledgePersonal: ['phone'] });
  assert.equal(plan(acknowledged).length, 2);
  refused(() => plan(column({ name: 'phone', type: 'string' })), /cannot show that data is free of personal data/);
});

test('P8: the schema digest must be accepted; it changes with what is exported', T, () => {
  const document = parseDatasetDocument(documentText());
  const dataset = document.datasets[0];
  const plans = planDataset(dataset);
  const digest = schemaDigest(dataset, plans);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  refused(
    () => acceptedPlans(dataset),
    /schema digest is sha256:[0-9a-f]{64} \(the document has no acceptedSchema\)/,
    'SCHEMA_NOT_ACCEPTED',
  );
  const accepted = parseDatasetDocument(documentText((d) => ({ ...d, acceptedSchema: digest }))).datasets[0];
  assert.ok(acceptedPlans(accepted)[0].schemaDigest === digest, 'accepted');
  const renamed = parseDatasetDocument(
    documentText((d) => ({
      ...d,
      acceptedSchema: digest,
      columns: d.columns.map((c) => (c.name === 'name' ? { ...c, from: 'title' } : c)),
    })),
  ).datasets[0];
  refused(() => acceptedPlans(renamed), /It exports:\n  id: string\n  name: string from title/, 'SCHEMA_NOT_ACCEPTED');
});

test(
  'the document is unambiguous: duplicate members, numeric predicates, null payloads, URLs with credentials',
  T,
  () => {
    refused(() => parseDatasetDocument('{"datasets":[],"datasets":[]}'), /a member name appears twice/);
    const pub = (equals) => (d) => ({ ...d, public: { when: { column: 'is_public', equals } } });
    refused(() => plan(pub(1)), /must be a string or a boolean/);
    assert.equal(plan(pub(true)).length, 2);
    refused(() => plan((d) => ({ ...d, files: [{ ...d.files[0], payload: null }] })), /payload/);
    const from = (url) => (d) => ({ ...d, from: { kind: 'file', format: 'csv', url } });
    assert.equal(plan(from('https://exports.example.com/stores.csv')).length, 2);
    for (const url of [
      'https://user:pw@exports.example.com/x.csv',
      'http://exports.example.com/x.csv',
      'https://a b',
    ]) {
      refused(() => plan(from(url)), /https URL/);
    }
  },
);

test('P4 reads common name forms: digits, acronyms, camel case', T, () => {
  for (const name of ['email2', 'phone1', 'SSNNumber', 'userIDEmail', 'home_Address', 'IPAddress']) {
    assert.ok(looksPersonal(name), `${name} looks personal`);
  }
  for (const name of ['store_id', 'opening2', 'CellBits', 'region']) assert.ok(!looksPersonal(name), `${name}`);
});

test('the meta of each file is checked with the format rules before any row is read', T, () => {
  refused(() => plan((d) => ({ ...d, files: [{ ...d.files[0], key: ['id', 'id'] }] })), /the file's meta: .*twice/);
  const sameGeo = (d) => ({ ...d, files: [{ ...d.files[1], key: [{ geo: ['lat', 'lat'], bits: 28 }, 'id'] }] });
  refused(() => plan(sameGeo), /lat and lng must be two different names/);
});

test('a "__proto__" member is an unknown field, never inherited publicness', T, () => {
  const text = documentText((d) => ({ ...d, public: undefined }));
  const inherited = text.replace(
    '"name":"stores"',
    '"__proto__":{"public":{"acknowledge":"every row of stores is public"}},"name":"stores"',
  );
  refused(() => planDataset(parseDatasetDocument(inherited).datasets[0]), /unknown field "__proto__"/);
});
