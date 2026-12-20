// Models of structured content (docs/contracts/structured-content.md §2 and §5.3): every refusal names the file,
// its code and the JSON path of the refused part. Nothing here reads a row.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseModel } from '@foliwake/tabular-core';

import { editField, eventModel, modelOf, refused, withFields } from './structured-fixtures.js';

const T = { timeout: 30_000 };
const INVALID = 'COLLECTION_CONFIG_INVALID';
const NOT_PUBLIC = 'COLLECTION_NOT_PUBLIC';

const model = (change) => modelOf(eventModel(change));
const field = (index, extra) => model(editField(index, extra));

test('the example model parses: fields, defaults, key and display', T, () => {
  const parsed = model();
  assert.equal(parsed.key, 'id');
  assert.deepEqual(
    parsed.fields.map((f) => [f.name, f.type, f.public, f.required]),
    [
      ['id', 'string', true, false],
      ['year', 'int', true, true],
      ['title', 'string', true, true],
      ['place', 'ref', true, false],
      ['picture', 'file', true, false],
      ['ready', 'bool', false, false],
    ],
  );
  assert.equal(parsed.fields[3].collection, 'places');
  assert.deepEqual(parsed.display, { kind: 'term', label: 'title', title: 'year', href: null });
});

test('the file: JSON, size, schema, members, name', T, () => {
  refused(() => parseModel('event', '{'), INVALID, '$', /models\/event\.json \$: is not JSON/);
  refused(() => parseModel('event', `{"x":"${'y'.repeat(70_000)}"}`), INVALID, '$', /over 64 KiB/);
  refused(() => parseModel('event', '{"schema":1,"schema":2}'), INVALID, '$', /twice/);
  refused(() => model((m) => ({ ...m, schema: 'foliwake-model/2' })), INVALID, '$.schema', /foliwake-model\/1/);
  refused(() => model((m) => ({ ...m, extra: true })), INVALID, '$.extra', /is not a known member/);
  refused(() => model((m) => ({ ...m, fields: undefined })), INVALID, '$.fields', /is missing/);
  refused(() => parseModel('Event', JSON.stringify(eventModel())), INVALID, '$', /model name/);
  refused(() => model((m) => ({ ...m, label: { english: 'x' } })), INVALID, '$.label', /language tag/);
});

test('fields: list, names, types, flags', T, () => {
  refused(() => model(withFields(() => [])), INVALID, '$.fields', /list of 1 to 64/);
  const many = Array.from({ length: 65 }, (_, i) => ({ name: `f${i}`, type: 'string' }));
  refused(
    () => model((m) => ({ ...m, key: undefined, display: undefined, fields: many })),
    INVALID,
    '$.fields',
    /1 to 64/,
  );
  refused(() => field(1, { name: 'Year' }), INVALID, '$.fields[1].name', /a-z, 0-9, "_"/);
  refused(() => field(1, { name: 'id' }), INVALID, '$.fields', /"id" appears twice/);
  refused(() => field(1, { type: 'number' }), INVALID, '$.fields[1].type', /one of string, int/);
  refused(() => field(1, { colour: 'red' }), INVALID, '$.fields[1].colour', /is not a known member/);
  refused(() => field(1, { required: 'yes' }), INVALID, '$.fields[1].required', /true or false/);
  refused(() => field(1, { public: 1 }), INVALID, '$.fields[1].public', /true or false/);
  refused(() => field(1, { label: { en: '' } }), INVALID, '$.fields[1].label.en', /1 to 200 characters/);
  refused(() => field(1, { localized: true }), INVALID, '$.fields[1].localized', /only a string or markdown/);
});

test('members of one type are refused on another', T, () => {
  refused(() => field(1, { pattern: '[0-9]+' }), INVALID, '$.fields[1].pattern', /only a string field/);
  refused(() => field(2, { min: 1 }), INVALID, '$.fields[2].min', /only a int field/);
  refused(() => field(1, { collection: 'places' }), INVALID, '$.fields[1].collection', /only a ref field/);
  refused(() => field(1, { kinds: ['image'] }), INVALID, '$.fields[1].kinds', /only a file field/);
  refused(() => field(1, { paths: ['/a'] }), INVALID, '$.fields[1].paths', /only a json field/);
});

test('value checks: maxLength, enum, min and max', T, () => {
  refused(() => field(0, { maxLength: 0 }), INVALID, '$.fields[0].maxLength', /1 to 65536/);
  refused(() => field(0, { maxLength: 1.5 }), INVALID, '$.fields[0].maxLength', /whole number/);
  refused(() => field(0, { enum: [] }), INVALID, '$.fields[0].enum', /list of 1 to 256/);
  refused(() => field(0, { enum: ['a', 'a'] }), INVALID, '$.fields[0].enum', /"a" appears twice/);
  refused(() => field(1, { min: 10, max: 1 }), INVALID, '$.fields[1].min', /above "max"/);
  assert.equal(field(1, { min: -5, max: 5 }).fields[1].checks.min, -5);
});

test('pattern: RE2 syntax only, bounded, compiled once at parse', T, () => {
  refused(() => field(0, { pattern: '(a)\\1' }), INVALID, '$.fields[0].pattern', /not an RE2 pattern/);
  refused(() => field(0, { pattern: '(?=a)a' }), INVALID, '$.fields[0].pattern', /not an RE2 pattern/);
  refused(() => field(0, { pattern: '(' }), INVALID, '$.fields[0].pattern', /not an RE2 pattern/);
  refused(() => field(0, { pattern: 'a'.repeat(257) }), INVALID, '$.fields[0].pattern', /1 to 256 characters/);
  refused(() => field(0, { pattern: '' }), INVALID, '$.fields[0].pattern', /1 to 256 characters/);
  refused(() => field(0, { pattern: '\\p{L}{0,999}' }), INVALID, '$.fields[0].pattern', /more than 1000 instructions/);
  refused(() => field(0, { pattern: 'a{1001}' }), INVALID, '$.fields[0].pattern', /invalid repeat count/);
  refused(() => field(0, { pattern: 7 }), INVALID, '$.fields[0].pattern', /must be a string/);
  assert.equal(
    field(0, { pattern: '^[0-9A-Z]+(?:\\.[0-9]+)*$' }).fields[0].checks.pattern,
    '^[0-9A-Z]+(?:\\.[0-9]+)*$',
  );
});

test('pattern boundaries: 256 code points, 1000 instructions', T, () => {
  assert.ok(field(0, { pattern: 'a'.repeat(256) }));
  refused(() => field(0, { pattern: 'a'.repeat(257) }), INVALID, '$.fields[0].pattern', /1 to 256 characters/);
  const astral = '\u{1F600}'.repeat(129);
  assert.equal(astral.length, 258, 'more UTF-16 units than the limit, fewer code points');
  assert.ok(field(0, { pattern: astral }), 'the length counts code points');
  assert.ok(field(0, { pattern: 'a{998}' }), 'a program of exactly 1000 instructions');
  refused(() => field(0, { pattern: 'a{999}' }), INVALID, '$.fields[0].pattern', /more than 1000 instructions/);
  assert.ok(field(0, { pattern: 'a{0,499}' }), 'a program of exactly 1000 instructions');
  refused(() => field(0, { pattern: 'a{0,500}' }), INVALID, '$.fields[0].pattern', /more than 1000 instructions/);
});

test('accepted text and numbers are canonical, so the rules blob can always be digested', T, () => {
  const decomposed = 'Cafe\u0301';
  refused(() => model((m) => ({ ...m, label: { en: decomposed } })), INVALID, '$.label.en', /NFC/);
  refused(() => field(0, { enum: ['x', decomposed] }), INVALID, '$.fields[0].enum[1]', /NFC/);
  refused(() => field(0, { pattern: decomposed }), INVALID, '$.fields[0].pattern', /NFC/);
  const pointer = { name: 'hours', type: 'json', localized: undefined, paths: ['/e\u0301'] };
  refused(() => field(2, pointer), INVALID, '$.fields[2].paths[0]', /NFC/);
  const text = JSON.stringify(eventModel(editField(1, { min: 1 }))).replace('"min":1', '"min":-0');
  refused(() => parseModel('event', text), INVALID, '$.fields[1].min', /whole number/);
});

test('json fields name their paths or acknowledge the whole value (P3)', T, () => {
  const json = (extra) => field(5, { name: 'hours', type: 'json', ...extra });
  refused(() => json({}), INVALID, '$.fields[5]', /exactly one of "paths" or "acknowledgeSubtree"/);
  refused(
    () => json({ paths: ['/a'], acknowledgeSubtree: 'all of hours is public' }),
    INVALID,
    '$.fields[5]',
    /exactly one/,
  );
  refused(
    () => json({ acknowledgeSubtree: 'yes' }),
    INVALID,
    '$.fields[5].acknowledgeSubtree',
    /all of hours is public/,
  );
  refused(() => json({ paths: ['mon'] }), INVALID, '$.fields[5].paths[0]', /JSON pointer/);
  refused(() => json({ paths: ['/a~2'] }), INVALID, '$.fields[5].paths[0]', /"~0" or "~1"/);
  refused(() => json({ paths: ['/a', '/a'] }), INVALID, '$.fields[5].paths', /appears twice/);
  assert.equal(json({ acknowledgeSubtree: 'all of hours is public' }).fields[5].paths, null);
});

test('ref and file fields', T, () => {
  refused(() => field(3, { collection: undefined }), INVALID, '$.fields[3]', /needs "collection"/);
  refused(() => field(3, { collection: 'Places' }), INVALID, '$.fields[3].collection', /1 to 32 of a-z/);
  refused(() => field(4, { kinds: ['photo'] }), INVALID, '$.fields[4].kinds[0]', /one of image, audio/);
  refused(() => field(4, { kinds: [] }), INVALID, '$.fields[4].kinds', /list of 1 to 5/);
  refused(() => field(4, { from: 'site' }), INVALID, '$.fields[4].from', /must be "code"/);
  assert.deepEqual(field(4, { from: 'code' }).fields[4].file, { kinds: ['image'], fromCode: true });
});

test('the key: one public string field, not localized (§5.3: the key is no exception)', T, () => {
  refused(() => model((m) => ({ ...m, key: 'nope' })), INVALID, '$.key', /not a field/);
  refused(() => model((m) => ({ ...m, key: 'year' })), INVALID, '$.key', /string field that is not localized/);
  refused(() => model((m) => ({ ...m, key: 'title' })), INVALID, '$.key', /string field that is not localized/);
  refused(() => field(0, { public: undefined }), NOT_PUBLIC, '$.key', /must say "public": true/);
  assert.equal(model((m) => ({ ...m, key: undefined, fields: m.fields.slice(1) })).key, null);
});

test('display: fields of accepted types, each public (§5.3)', T, () => {
  const display = (value) => model((m) => ({ ...m, display: value }));
  refused(() => display({ title: 'year' }), INVALID, '$.display.label', /is missing/);
  refused(() => display({ label: 'nope' }), INVALID, '$.display.label', /must name a field/);
  // A ref shows its target's text; it is no link and no picture.
  assert.equal(display({ label: 'title', title: 'place' }).display.title, 'place');
  refused(() => display({ label: 'title', href: 'place' }), INVALID, '$.display.href', /ref field; href takes url/);
  refused(() => display({ image: 'place', alt: 'title' }), INVALID, '$.display.image', /ref field; image takes file/);
  refused(() => display({ label: 'title', href: 'title' }), INVALID, '$.display.href', /href takes url/);
  refused(() => display({ image: 'picture' }), INVALID, '$.display.alt', /is missing/);
  refused(() => display({ image: 'title', alt: 'title' }), INVALID, '$.display.image', /image takes file/);
  refused(() => display({ label: 'title', title: 'ready' }), INVALID, '$.display.title', /bool field/);
  const privateYear = (m) => ({
    ...editField(1, { public: undefined })(m),
    display: { label: 'title', title: 'year' },
  });
  refused(() => model(privateYear), NOT_PUBLIC, '$.display.title', /"year" is shown to visitors/);
  const image = display({ image: 'picture', alt: 'title', width: 'year' });
  assert.deepEqual(image.display, { kind: 'image', image: 'picture', alt: 'title', width: 'year', height: null });
});

test('P4: a public field whose name looks personal needs acknowledgePersonal (§5.3)', T, () => {
  const email = (extra) => withFields((fields) => [...fields, { name: 'email', type: 'string', ...extra }]);
  refused(() => model(email({ public: true })), NOT_PUBLIC, '$.fields[6]', /"email" looks like personal data \(P4\)/);
  assert.equal(model(email({})).fields[6].public, false, 'a private field needs no acknowledgement');
  const acknowledged = (m) => ({ ...email({ public: true })(m), acknowledgePersonal: ['email'] });
  assert.equal(model(acknowledged).acknowledgePersonal[0], 'email');
  const contact = withFields((fields) => [
    ...fields,
    { name: 'contact', type: 'json', public: true, paths: ['/phone'] },
  ]);
  refused(() => model(contact), NOT_PUBLIC, '$.fields[6]', /"phone" looks like personal data/);
  refused(
    () => model((m) => ({ ...m, acknowledgePersonal: ['nope'] })),
    INVALID,
    '$.acknowledgePersonal',
    /not a field/,
  );
});

test('a picture field: code pictures and a picture display name the image kind', T, () => {
  const picture = (extra) => editField(4, extra);
  refused(
    () => model(picture({ from: 'code', kinds: ['audio'] })),
    INVALID,
    '$.fields[4].kinds',
    /"from": "code" names pictures/,
  );
  assert.equal(model(picture({ from: 'code', kinds: ['image', 'audio'] })).fields[4].file.fromCode, true);
  const shown = (m) => ({ ...picture({ kinds: ['audio'] })(m), display: { image: 'picture', alt: 'title' } });
  refused(() => model(shown), INVALID, '$.display.image', /names no pictures/);
});
