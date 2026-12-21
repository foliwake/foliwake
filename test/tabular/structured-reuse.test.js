// The reuse function of model and config changes (docs/contracts/structured-content.md §6.8): one row of its table per
// test. A version made under one set of rules can answer under another only when the new rules read a subset of what
// it holds. The mapping is not in the rules, so a mapping change never asks the question.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestOf, fieldsMadePrivate, mappingBlob, reuseRefusal, rulesBlob } from '@foliwake/tabular-core';

import { collectionOf, editField, eventModel, eventsCollection, modelOf, withFields } from './structured-fixtures.js';

const T = { timeout: 30_000 };

/** The contract's `event` model with more fields: limits to widen and tighten, a JSON value, a private text. */
const MORE = [
  { name: 'note', type: 'string', public: true, maxLength: 100 },
  { name: 'kind', type: 'string', public: true, enum: ['a', 'b'] },
  { name: 'rank', type: 'int', public: true, min: 1, max: 10 },
  { name: 'data', type: 'json', public: true, paths: ['/a', '/b'] },
  { name: 'memo', type: 'string', pattern: '^[a-z]+$' },
];
const base = (m) => withFields((fields) => [...fields, ...MORE])(m);
const NOTE = 6;
const KIND = 7;
const RANK = 8;
const DATA = 9;
const MEMO = 10;

/** The rules blob of the base model, edited by `change`, under the `events` collection edited by `config`. */
function rules(change = (m) => m, config = (c) => c) {
  return rulesBlob(modelOf(eventModel((m) => change(base(m)))), collectionOf(eventsCollection(config)));
}

const BEFORE = rules();
const reuses = (after) => reuseRefusal(BEFORE, after);
const yes = (after, what) => assert.equal(reuses(after), null, what);
const no = (after, rule) => assert.match(reuses(after) ?? 'reused', rule);
const without = (name) => withFields((fields) => fields.filter((f) => f.name !== name));

/** A value with every object's members in reverse order, as no writer of this engine orders them. */
const reordered = (value) =>
  Array.isArray(value)
    ? value.map(reordered)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([k, v]) => [k, reordered(v)]),
        )
      : value;

test('equal rules: reused, whatever order their members are read in', T, () => {
  yes(rules(), 'equal rules');
  yes(reordered(rules()), 'a blob read back from the store');
  assert.equal(reuseRefusal(reordered(BEFORE), rules(editField(NOTE, { maxLength: 500 }))), null);
});

test('a field removed, or made private: reused, and named as made private', T, () => {
  yes(rules(without('note')), 'removed');
  const hidden = rules(editField(NOTE, { public: undefined }));
  yes(hidden, 'made private');
  assert.deepEqual(fieldsMadePrivate(BEFORE, hidden), ['note']);
  assert.deepEqual(fieldsMadePrivate(BEFORE, rules(without('note'))), ['note']);
  assert.deepEqual(fieldsMadePrivate(BEFORE, BEFORE), []);
});

test('a new optional field: reused; a new required field: not', T, () => {
  const added = (extra) => withFields((fields) => [...fields, { name: 'extra', type: 'string', ...extra }]);
  yes(rules(added({ public: true })), 'a new optional public field reads as null');
  no(rules(added({ required: true })), /the new field "extra" is required/);
});

test('labels, the display among public fields and wider limits: reused', T, () => {
  yes(
    rules((m) => ({ ...m, label: { en: 'Event' } })),
    'model label',
  );
  yes(rules(editField(1, { label: { en: 'The year' } })), 'field label');
  yes(
    rules((m) => ({ ...m, display: { label: 'note' } })),
    'display',
  );
  yes(rules(editField(NOTE, { maxLength: 500 })), 'longer text');
  yes(rules(editField(2, { maxLength: 300 })), 'longer than the default 200');
  yes(rules(editField(KIND, { enum: ['a', 'b', 'c'] })), 'more values');
  yes(rules(editField(KIND, { enum: undefined })), 'any value');
  yes(rules(editField(RANK, { min: 0, max: 20 })), 'a wider range');
  yes(rules(editField(RANK, { min: undefined, max: undefined })), 'no range');
  yes(rules(editField(MEMO, { pattern: undefined })), 'no pattern');
  yes(rules(editField(DATA, { paths: ['/a'] })), 'fewer public JSON paths');
  yes(rules(editField(4, { kinds: undefined })), 'every kind of file');
});

test('the mapping (`fields`, `from`) is not in the rules', T, () => {
  const remapped = (c) => ({ ...c, from: { source: 'content', path: 'data/events.json' }, fields: { id: 'Key' } });
  const model = modelOf(eventModel(base));
  const before = collectionOf(eventsCollection());
  const after = collectionOf(eventsCollection(remapped));
  assert.equal(digestOf(rulesBlob(model, after)), digestOf(rulesBlob(model, before)));
  assert.notEqual(digestOf(mappingBlob(model, after)), digestOf(mappingBlob(model, before)));
});

test('a field made public: not reused', T, () => {
  no(rules(editField(5, { public: true })), /the field "ready" is made public/);
  no(rules(editField(DATA, { paths: ['/a', '/b', '/c'] })), /the JSON paths of the field "data" change/);
  const whole = editField(DATA, { paths: undefined, acknowledgeSubtree: 'all of data is public' });
  no(rules(whole), /the JSON paths of the field "data" change/);
});

test('rows, scope, key, a ref target, a type, required: not reused', T, () => {
  no(
    rules(undefined, (c) => ({ ...c, rows: { acknowledge: 'every row of events is public' } })),
    /which rows are public/,
  );
  no({ ...BEFORE, scope: { field: 'kind', page: 'kind' } }, /the scope changes/);
  no({ ...BEFORE, model: { ...BEFORE.model, key: 'note' } }, /the key field changes/);
  no(rules(editField(3, { collection: 'cities' })), /the collection the field "place" links to changes/);
  const retyped = BEFORE.model.fields.map((f) => (f.name === 'rank' ? { ...f, type: 'decimal' } : f));
  no({ ...BEFORE, model: { ...BEFORE.model, fields: retyped } }, /the type of the field "rank" changes/);
  no(rules(editField(2, { localized: undefined })), /the type of the field "title" changes/);
  no(rules(editField(1, { required: undefined })), /whether the field "year" is required changes/);
  no(rules(editField(NOTE, { required: true })), /whether the field "note" is required changes/);
  no({ ...BEFORE, normalizer: 'tabular-normalize/2' }, /the rules that read cells change/);
});

test('a tighter check: not reused', T, () => {
  no(rules(editField(NOTE, { maxLength: 50 })), /"note" has a tighter check \(its maximum length\)/);
  no(rules(editField(2, { maxLength: 150 })), /"title" has a tighter check \(its maximum length\)/);
  no(rules(editField(KIND, { enum: ['a'] })), /"kind" has a tighter check \(its allowed values\)/);
  no(rules(editField(NOTE, { enum: ['x'] })), /"note" has a tighter check \(its allowed values\)/);
  no(rules(editField(NOTE, { pattern: '^[a-z]+$' })), /"note" has a tighter check \(its pattern\)/);
  no(rules(editField(MEMO, { pattern: '^[a-c]+$' })), /"memo" has a tighter check \(its pattern\)/);
  no(rules(editField(RANK, { min: 2 })), /"rank" has a tighter check \(its minimum\)/);
  no(rules(editField(RANK, { max: 9 })), /"rank" has a tighter check \(its maximum\)/);
  const picture = (kinds) => rulesBlob(modelOf(eventModel(editField(4, { kinds }))), collectionOf(eventsCollection()));
  assert.match(reuseRefusal(picture(undefined), picture(['image'])), /its kinds of files/);
});
