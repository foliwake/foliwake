// Collections of structured content (docs/contracts/structured-content.md §3 and §5.3): the file alone, then the
// checks of one site's models and collections together. Every refusal names the file, its code and JSON path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkCollectionSite, digestOf, mappingBlob, parseCollection, rulesBlob } from '@foliwake/tabular-core';

import {
  collectionOf,
  editField,
  eventModel,
  eventsCollection,
  modelOf,
  placeModel,
  placesCollection,
  refused,
  withFields,
} from './structured-fixtures.js';

const T = { timeout: 30_000 };
const INVALID = 'COLLECTION_CONFIG_INVALID';
const NOT_PUBLIC = 'COLLECTION_NOT_PUBLIC';

const events = (change) => collectionOf(eventsCollection(change));
const from = (value) => events((c) => ({ ...c, from: value }));
const outputs = (list) => events((c) => ({ ...c, outputs: list }));

test('the example collection parses; the mapping and the source are optional', T, () => {
  const parsed = events();
  assert.equal(parsed.model, 'event');
  assert.deepEqual(parsed.from, { source: 'drive', path: 'Data/Events', tab: 'Events' });
  assert.deepEqual(parsed.rows, { kind: 'when', field: 'ready', equals: true });
  const bare = collectionOf(
    placesCollection((c) => ({ ...c, from: { path: 'data/places.json' } })),
    'places',
  );
  assert.deepEqual({ ...bare.fields }, {}, 'an unlisted field reads the column of its own name');
  assert.equal(bare.from.source, 'content', 'no source: the primary source');
});

test('the file: name, reserved names, schema, members', T, () => {
  const text = JSON.stringify(eventsCollection());
  for (const name of ['pages', 'asset', 'page', 'https', 'mailto', 'data']) {
    refused(() => parseCollection(name, text), INVALID, '$', new RegExp(`"${name}" is reserved`));
  }
  refused(() => parseCollection('Events', text), INVALID, '$', /collections\/Events\.json \$: the collection name/);
  refused(() => events((c) => ({ ...c, schema: 'x' })), INVALID, '$.schema', /foliwake-collection\/1/);
  refused(() => events((c) => ({ ...c, extra: 1 })), INVALID, '$.extra', /is not a known member/);
  refused(() => events((c) => ({ ...c, rows: undefined })), INVALID, '$.rows', /is missing/);
  refused(() => events((c) => ({ ...c, model: 'Event' })), INVALID, '$.model', /a model name/);
  refused(() => events((c) => ({ ...c, pages: { path: '/x' } })), INVALID, '$.pages', /not supported yet/);
});

test('from: a source of this site, a path inside it, a tab', T, () => {
  refused(() => from({ source: 'drive' }), INVALID, '$.from.path', /is missing/);
  refused(() => from({ source: 'Drive', path: 'a' }), INVALID, '$.from.source', /content source/);
  for (const path of ['../secrets', '/Data/Events', 'Data//Events', 'Data/./Events', 'Data\\Events']) {
    refused(() => from({ source: 'drive', path }), INVALID, '$.from.path', /a path inside the source/);
  }
  refused(() => from({ source: 'drive', path: '' }), INVALID, '$.from.path', /1 to 512 characters/);
  refused(() => from({ source: 'drive', path: 'a', tab: '' }), INVALID, '$.from.tab', /1 to 100 characters/);
});

test('fields: model field → column name or JSON pointer', T, () => {
  const mapping = (fields) => events((c) => ({ ...c, fields }));
  refused(() => mapping(['ID']), INVALID, '$.fields', /must be an object/);
  refused(() => mapping({ Title: 'Title' }), INVALID, '$.fields', /"Title" is not a field name/);
  refused(() => mapping({ title: '' }), INVALID, '$.fields.title', /1 to 256 characters/);
  refused(() => mapping({ title: 'Ti\ntle' }), INVALID, '$.fields.title', /control characters/);
  refused(() => mapping({ title: '/a/b/c/d/e/f/g/h/i' }), INVALID, '$.fields.title', /1 to 8 segments/);
  refused(() => mapping({ title: '/a~2' }), INVALID, '$.fields.title', /"~0" or "~1"/);
  assert.equal(mapping({ title: '/properties/name' }).fields.title, '/properties/name');
});

test('rows: a predicate or the exact acknowledgement (P2); scope', T, () => {
  const rows = (value) => events((c) => ({ ...c, rows: value }));
  refused(() => rows({}), INVALID, '$.rows.when', /is missing/);
  refused(() => rows({ acknowledge: 'all public' }), INVALID, '$.rows.acknowledge', /every row of events is public/);
  refused(() => rows({ when: { field: 'ready' } }), INVALID, '$.rows.when.equals', /is missing/);
  refused(
    () => rows({ when: { field: 'ready', equals: 1 } }),
    INVALID,
    '$.rows.when.equals',
    /string or true or false/,
  );
  const scope = (value) => events((c) => ({ ...c, scope: value }));
  refused(() => scope({ field: 'country' }), INVALID, '$.scope.page', /is missing/);
  refused(() => scope({ field: 'country', page: 'Country' }), INVALID, '$.scope.page', /a page field name/);
});

test('outputs: a shape per format, and always a field list (§5.3)', T, () => {
  const json = { format: 'json', target: '/data/events.json', fields: ['id', 'title'] };
  const fwix = { format: 'fwix', name: 'events', tag: 'events/1', fields: ['id', 'year'], key: ['id'] };
  assert.equal(outputs([json, fwix]).outputs.length, 2);
  refused(() => outputs([]), INVALID, '$.outputs', /list of 1 to 16/);
  refused(() => outputs([{ ...json, fields: undefined }]), NOT_PUBLIC, '$.outputs[0]', /lists the fields it exports/);
  refused(() => outputs([{ ...fwix, fields: undefined }]), NOT_PUBLIC, '$.outputs[0]', /lists the fields/);
  refused(() => outputs([{ ...json, fields: [] }]), INVALID, '$.outputs[0].fields', /list of 1 to 64/);
  refused(() => outputs([{ ...json, format: 'csv' }]), INVALID, '$.outputs[0].format', /"json" or "fwix"/);
  refused(() => outputs([{ ...json, target: 'data.json' }]), INVALID, '$.outputs[0].target', /site path/);
  refused(() => outputs([{ ...json, include: ['/x/**'] }]), INVALID, '$.outputs[0].include', /is not a known member/);
  refused(() => outputs([json, json]), INVALID, '$.outputs', /appears twice/);
  refused(
    () => outputs([{ ...fwix, key: ['title'] }]),
    INVALID,
    '$.outputs[0].key[0]',
    /not one of the output's fields/,
  );
  const geo = { geo: ['lat', 'lng'], bits: 27 };
  refused(() => outputs([{ ...fwix, key: [geo] }]), INVALID, '$.outputs[0].key[0].bits', /even/);
  const near = { ...fwix, key: [{ geo: ['lat', 'lng'], bits: 28 }], fields: ['id', 'lat'] };
  refused(() => outputs([near]), INVALID, '$.outputs[0].key[0]', /"lng" is not one of the output's fields/);
});

/** The site of the example: models event and place, collections events and places, with edits. */
function site({ event = (m) => m, place = (m) => m, collection = (c) => c, extra = [] } = {}) {
  const models = [modelOf(eventModel(event)), modelOf(placeModel(place), 'place')];
  const collections = [events(collection), collectionOf(placesCollection(), 'places'), ...extra];
  return checkCollectionSite(models, collections);
}

test('a site: each collection reads fields of its own model', T, () => {
  assert.equal(site().collections.size, 2);
  refused(() => site({ collection: (c) => ({ ...c, model: 'nope' }) }), INVALID, '$.model', /no models\/nope\.json/);
  const mapping = (c) => ({ ...c, fields: { nope: 'Nope' } });
  refused(() => site({ collection: mapping }), INVALID, '$.fields.nope', /not a field of the model "event"/);
  const when = (field, equals) => (c) => ({ ...c, rows: { when: { field, equals } } });
  refused(() => site({ collection: when('nope', true) }), INVALID, '$.rows.when.field', /not a field/);
  refused(() => site({ collection: when('year', true) }), INVALID, '$.rows.when.field', /bool or string field/);
  refused(() => site({ collection: when('ready', 'yes') }), INVALID, '$.rows.when.equals', /must be a boolean/);
  const scope = (field) => (c) => ({ ...c, scope: { field, page: 'country' } });
  refused(() => site({ collection: scope('year') }), INVALID, '$.scope.field', /string field/);
  refused(() => site({ collection: scope('id') }), INVALID, '$.scope.field', /cannot be the key field/);
  refused(() => site({ collection: scope('nope') }), INVALID, '$.scope.field', /not a field/);
  refused(() => site({ collection: scope('title') }), INVALID, '$.scope.field', /not localized/);
});

test('a site: output fields and mapped columns are public, P4 included (§5.3)', T, () => {
  const output = (fields) => (c) => ({ ...c, outputs: [{ format: 'json', target: '/data/e.json', fields }] });
  refused(
    () => site({ collection: output(['id', 'ready']) }),
    NOT_PUBLIC,
    '$.outputs[0].fields[1]',
    /"ready" is exported/,
  );
  refused(() => site({ collection: output(['id', 'nope']) }), INVALID, '$.outputs[0].fields[1]', /not a field/);
  const contact = withFields((fields) => [...fields, { name: 'contact', type: 'string', public: true }]);
  const mapped = (c) => ({ ...c, fields: { ...c.fields, contact: 'E-mail' } });
  refused(() => site({ event: contact, collection: mapped }), NOT_PUBLIC, '$.fields.contact', /looks like personal/);
  const acknowledged = (m) => ({ ...contact(m), acknowledgePersonal: ['contact'] });
  assert.equal(site({ event: acknowledged, collection: mapped }).collections.size, 2);
});

test('a site: a ref names a keyed collection whose model has a display', T, () => {
  const target = (name) => editField(3, { collection: name });
  refused(() => site({ event: target('towns') }), INVALID, '$.fields[3].collection', /no collections\/towns\.json/);
  const keyless = (m) => ({ ...m, key: undefined, display: undefined });
  refused(() => site({ place: keyless }), INVALID, '$.fields[3].collection', /"places" has no key/);
  refused(
    () => site({ place: (m) => ({ ...m, display: undefined }) }),
    INVALID,
    '$.fields[3].collection',
    /no display/,
  );
  assert.throws(() => site({ event: target('towns') }), /models\/event\.json \$\.fields\[3\]\.collection/);
});

test('a site: a display may show a ref, whose target display shows none (one level)', T, () => {
  const shown = (m) => ({ ...m, display: { label: 'title', title: 'place' } });
  assert.equal(site({ event: shown }).collections.size, 2);
  const back = (m) => ({
    ...withFields((fields) => [...fields, { name: 'event', type: 'ref', collection: 'events', public: true }])(m),
    display: { label: 'name', title: 'event' },
  });
  refused(() => site({ event: shown, place: back }), INVALID, '$.fields[3].collection', /shows a ref field too/);
  // Not shown by the display, a ref may point at a model whose display shows one.
  assert.equal(site({ place: back }).collections.size, 2);
});

test('a site has at most 50 collections', T, () => {
  const names = Array.from({ length: 49 }, (_, i) => `places-${i}`);
  const extra = names.map((name) =>
    parseCollection(
      name,
      JSON.stringify(
        placesCollection((c) => ({
          ...c,
          rows: { acknowledge: `every row of ${name} is public` },
        })),
      ),
    ),
  );
  refused(() => site({ extra }), INVALID, '$', /at most 50 collections/);
});

test('a site refuses a second model or collection of one name', T, () => {
  const models = [modelOf(eventModel()), modelOf(placeModel(), 'place')];
  const places = collectionOf(placesCollection(), 'places');
  const twice = [events(), places, places];
  refused(() => checkCollectionSite(models, twice), INVALID, '$', /collections\/places\.json \$: is a second/);
  const modelTwice = [...models, modelOf(placeModel(), 'place')];
  refused(() => checkCollectionSite(modelTwice, [events(), places]), INVALID, '$', /models\/place\.json/);
});

test('a field named like an Object member maps to its own column, and the blobs digest', T, () => {
  const model = modelOf(placeModel(withFields((f) => [...f, { name: 'constructor', type: 'string' }])), 'place');
  const places = collectionOf(placesCollection(), 'places');
  const mapping = mappingBlob(model, places);
  assert.equal(mapping.fields.constructor, 'constructor');
  assert.match(digestOf(mapping), /^sha256:[0-9a-f]{64}$/);
  assert.match(digestOf(rulesBlob(model, places)), /^sha256:[0-9a-f]{64}$/);
  const mapped = collectionOf(
    placesCollection((c) => ({ ...c, fields: { constructor: 'Builder' } })),
    'places',
  );
  assert.equal(mappingBlob(model, mapped).fields.constructor, 'Builder');
});
