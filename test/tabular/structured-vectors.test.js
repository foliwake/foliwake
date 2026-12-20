// Golden vectors of structured content (docs/contracts/structured-content.md §9): the inputs parse, every record
// and digest is computed again and equals the checked-in value, every binding replays from the versions it names,
// and the properties the records exist for hold. Also `project`, file evidence, the keep-binding rule and the
// linear-time pattern matcher.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as lib from '@foliwake/tabular-core';

import {
  computeVectors,
  rowsByVersion,
  siteOf,
  usesOf,
} from '../../packages/tabular-core/vectors/structured/compute.mjs';

const DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/tabular-core/vectors/structured',
);
const read = (name) => JSON.parse(readFileSync(path.join(DIR, name), 'utf8'));
const INPUTS = read('inputs.json');
const EXPECTED = read('expected.json');
const T = { timeout: 30_000 };

const computed = computeVectors(lib, INPUTS);
const binding = (name) => computed.bindings.find((b) => b.name === name);
const derivation = (name) => computed.derivations.find((d) => d.name === name).record;
const siteA = siteOf(lib, INPUTS.sites.a);
const modelA = (collection) => siteA.models.get(siteA.collections.get(collection).model);
const places = (key) => INPUTS.rows.places.find((row) => row.id === key);
const resolver = (field, key) => ({ collection: 'places', scope: '', model: modelA('places'), row: places(key) });

test('the vectors parse and every record and digest equals the golden value', T, () => {
  for (const site of Object.values(INPUTS.sites)) siteOf(lib, site);
  assert.deepEqual(computed, EXPECTED, 'a record or digest changed; rebuild the vectors only on purpose');
});

test('every binding replays from the rows of the versions it names', T, () => {
  const byVersion = rowsByVersion(lib, INPUTS);
  for (const recorded of computed.bindings) {
    const use = INPUTS.uses.find((u) => u.name === recorded.name);
    const rows = { ...INPUTS.rows };
    for (const [collection, id] of Object.entries(recorded.binding.versions)) rows[collection] = byVersion.get(id);
    assert.deepEqual(usesOf(lib, INPUTS, siteOf(lib, INPUTS.sites[use.site]), use, rows), recorded.uses, use.name);
  }
});

test('golden: two keys with equal labels give different uses records', T, () => {
  const [a, b] = [binding('brisbane'), binding('brisbane-town')];
  assert.equal(a.uses[0].took, b.uses[0].took, 'both rendered the same label');
  assert.notEqual(a.binding.uses, b.binding.uses);
});

test('golden: one child row per ref; retargeted to an equal label, the record and the version change', T, () => {
  const event = binding('event');
  assert.equal(event.uses.length, 2);
  const child = event.uses[1];
  assert.deepEqual(
    { occ: child.occ, via: child.via, as: child.as, fields: child.fields },
    { occ: 'block:1:event', via: 'place', as: 'places:brisbane', fields: ['name'] },
  );
  const retargeted = binding('event-retargeted');
  assert.equal(retargeted.uses[0].took, event.uses[0].took, 'the parent shows the same display of its place');
  assert.equal(retargeted.uses[1].took, child.took);
  assert.equal(retargeted.uses[1].as, 'places:brisbane-town');
  assert.notEqual(retargeted.binding.uses, event.binding.uses);
  assert.notEqual(retargeted.binding.versions.events, event.binding.versions.events, 'it binds the edited rows');
  const menu = binding('menu').uses;
  const refs = INPUTS.rows.menu.filter((row) => row.origin !== null).length;
  assert.equal(menu.filter((use) => use.via === 'origin').length, refs, 'a null ref has no child row');
  assert.equal(binding('event-picture').uses.length, 1, 'no ref rendered, no child row');
});

test('golden: a whole keyed collection whose keys change under equal labels changes took', T, () => {
  const [before, after] = [binding('places'), binding('places-renamed')];
  assert.notEqual(before.uses[0].took, after.uses[0].took);
  assert.notEqual(before.binding.uses, after.binding.uses);
});

test('golden: one raw table under two rule sets gives two versions', T, () => {
  const [a, b] = [derivation('events-under-a'), derivation('events-under-b')];
  assert.equal(a.table, b.table);
  assert.notEqual(a.rules, b.rules);
  assert.notEqual(a.version, b.version);
  assert.equal(computed.versions['a/events'].record.rows, computed.versions['b/events'].record.rows);
});

test('golden: equal rows from two sources give one ID', T, () => {
  const [json, sheet] = [derivation('places-from-json'), derivation('places-from-sheet')];
  assert.notEqual(json.table, sheet.table);
  assert.notEqual(json.mapping, sheet.mapping);
  assert.equal(json.version, sheet.version);
  assert.equal(computed.versions['a/places'].id, computed.versions['sheet/places'].id);
});

test('a reorder changes the listing, not the index; a keyless version has no index', T, () => {
  const version = (name, rows) => lib.collectionVersion(modelA(name), siteA.collections.get(name), rows).record;
  const rows = INPUTS.rows.places;
  const [before, after] = [version('places', rows), version('places', [...rows].reverse())];
  assert.equal(before.index, after.index);
  assert.notEqual(before.listing, after.listing);
  assert.equal('index' in version('menu', INPUTS.rows.menu), false);
  const twice = [...rows, { id: 'Sydney', name: 'Sydney' }];
  const duplicate = (e) => e.code === 'COLLECTION_KEY_DUPLICATE' && /rows 1 and 4/.test(e.message);
  assert.throws(() => version('places', twice), duplicate);
});

test('project: public fields only, localized by language, a ref as its target display', T, () => {
  const event = siteOf(lib, INPUTS.sites.b).models.get('event');
  const row = INPUTS.rows.events[1];
  const at = (language) => lib.project(event, row, ['title'], { language, defaultLanguage: 'en' }).title;
  assert.equal(at('de-CH'), 'Queensland wird eine eigene Kolonie');
  assert.equal(at('ka'), 'Queensland becomes a separate colony', 'the default language');
  const notPublic = (e) => e.code === 'COLLECTION_NOT_PUBLIC';
  assert.throws(() => lib.project(event, row, ['picture'], INPUTS.options), notPublic);
  assert.throws(() => lib.project(event, row, ['ready'], INPUTS.options), notPublic);
  const withPlace = lib.project(event, row, ['place'], { ...INPUTS.options, target: resolver });
  assert.deepEqual(withPlace, { place: { name: 'Brisbane' } }, 'the display, never the key');
  assert.throws(() => lib.project(event, row, ['place'], INPUTS.options), /no resolver/);
  assert.deepEqual(lib.project(event, { ...row, place: null }, ['place'], INPUTS.options), { place: null });
});

test('json is cut to listed scalars; an object or list at a listed pointer is refused (P3)', T, () => {
  const value = { mon: '9-17', sun: null, note: 'private' };
  assert.deepEqual({ ...lib.cutJson(value, ['/mon', '/sun', '/tue']) }, { mon: '9-17', sun: null });
  const nested = (e) => e.code === 'ROW_INVALID' && /\/a holds an object or a list/.test(e.message);
  assert.throws(() => lib.cutJson({ a: { email: 'x' } }, ['/a']), nested);
  assert.throws(() => lib.cutJson({ a: ['x'] }, ['/a']), /\/a holds an object or a list/);
});

test('file evidence: one digest per rendered file, and no other', T, () => {
  const event = modelA('events');
  const row = INPUTS.rows.events[0];
  const options = INPUTS.options;
  const digest = INPUTS.uses.find((u) => u.name === 'event-picture').files.picture;
  assert.match(lib.tookOfEntity(event, row, ['title', 'picture'], options, { picture: digest }), /^sha256:/);
  assert.throws(() => lib.tookOfEntity(event, row, ['title', 'picture'], options), /rendered files \(picture\)/);
  assert.throws(() => lib.tookOfEntity(event, row, ['title'], options, { picture: digest }), /rendered files/);
  assert.throws(() => lib.tookOfEntity(event, row, ['picture'], options, { picture: 'sha256:x' }), /sha256:<64/);
  const unrelated = (e) => /rendered files \(none\)/.test(e.message);
  assert.throws(() => lib.tookOfEntity(event, row, ['title'], options, { '': digest }), unrelated);
  const one = {
    occ: 'block:3:events',
    collection: 'events',
    scope: '',
    model: event,
    fields: ['title', 'picture'],
    options,
    target: resolver,
    rows: [row],
  };
  assert.ok(lib.usesOfCollection({ ...one, files: [{ picture: digest }] }));
  const beyond = [{ picture: digest }, { picture: digest }];
  assert.throws(() => lib.usesOfCollection({ ...one, files: beyond }), /rows that are not there/);
  const blank = { ...row, picture: null };
  assert.match(lib.tookOfEntity(event, blank, ['title', 'picture'], options), /^sha256:/, 'no file, no digest');
});

test('the keep-binding rule: byte-identical uses and fitting rules over every bound collection', T, () => {
  const event = binding('event');
  const bytes = (name) => lib.usesRecordBytes(binding(name).uses);
  const model = (label) => ({ label, key: 'id', fields: [], display: null, acknowledgePersonal: [] });
  const rules = (rows, label = null) => ({
    schema: 'collection-rules/1',
    model: model(label),
    rows,
    scope: null,
    normalizer: 'tabular-normalize/1',
  });
  const every = { kind: 'acknowledge' };
  const same = { bound: rules(every), compiling: rules(every) };
  const changed = { bound: rules(every), compiling: rules({ kind: 'when', field: 'ready', equals: true }) };
  const relabelled = { bound: rules(every), compiling: rules(every, { en: 'Events' }) };
  const ask = (currentUses, rules) =>
    lib.keepsBinding({ previous: event.binding, previousUses: bytes('event'), currentUses, rules });
  assert.equal(ask(bytes('event'), { events: same, places: same }), true);
  assert.equal(ask(bytes('event-retargeted'), { events: same, places: same }), false);
  assert.equal(ask(bytes('event'), { events: same, places: changed }), false);
  assert.equal(ask(bytes('event'), { events: relabelled, places: same }), true, 'rules its version can answer');
  assert.throws(() => ask(bytes('event'), {}), /every bound collection/);
  assert.throws(() => ask(bytes('event'), { events: same }), /every bound collection/);
  assert.throws(() => ask(bytes('event'), { 'events\nplaces': same }), /every bound collection/);
  assert.throws(() => lib.entityBinding(event.uses, { 'events\nplaces': event.binding.versions.events }), /uses name/);
});

test('a binding names exactly the collections its uses name, and a page without uses has none', T, () => {
  const { uses, binding: bound } = binding('event');
  assert.deepEqual(Object.keys(bound.versions).sort(), ['events', 'places']);
  assert.throws(() => lib.entityBinding(uses, { events: bound.versions.events }), /collections the uses name/);
  assert.throws(() => lib.entityBinding([], {}), /no binding/);
  assert.throws(() => lib.usesRecordBytes([{ ...uses[1] }]), /child row follows its parent/);
});

test('patterns match the whole value in linear time; a hostile pattern cannot stall', T, () => {
  const sign = lib.compilePattern('^[0-9A-Z]+(?:\\.[0-9]+)*$');
  assert.equal(sign.matches('5.19.1'), true);
  assert.equal(lib.compilePattern('[0-9]+').matches('12a'), false, 'the whole value, not a part of it');
  const hostile = lib.compilePattern('(a+)+$');
  const started = performance.now();
  assert.equal(hostile.matches(`${'a'.repeat(65_536)}!`), false);
  assert.ok(performance.now() - started < 5_000, 'a backtracking engine takes longer than the age of the universe');
});
