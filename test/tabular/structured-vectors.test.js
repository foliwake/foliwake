// Golden vectors of structured content (docs/contracts/structured-content.md §9): the inputs parse, every record
// and digest is computed again and equals the checked-in value, and the properties the records exist for hold.
// Also `project`, the keep-binding rule and the linear-time pattern matcher.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as lib from '@foliwake/tabular-core';

import { computeVectors, siteOf } from '../../packages/tabular-core/vectors/structured/compute.mjs';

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

test('the vectors parse and every record and digest equals the golden value', T, () => {
  for (const site of Object.values(INPUTS.sites)) siteOf(lib, site);
  assert.deepEqual(computed, EXPECTED, 'a record or digest changed; rebuild the vectors only on purpose');
});

test('golden: two keys with equal labels give different uses records', T, () => {
  const [a, b] = [binding('brisbane'), binding('brisbane-town')];
  assert.equal(a.uses[0].took, b.uses[0].took, 'both rendered the same label');
  assert.notEqual(a.binding.uses, b.binding.uses);
});

test('golden: one child row per ref, also when retargeted to an equal label', T, () => {
  const event = binding('event').uses;
  assert.equal(event.length, 2);
  assert.deepEqual(
    { occ: event[1].occ, via: event[1].via, as: event[1].as, fields: event[1].fields },
    { occ: 'block:1:event', via: 'place', as: 'places:brisbane', fields: ['name'] },
  );
  const retargeted = binding('event-retargeted');
  assert.equal(retargeted.uses[1].took, event[1].took);
  assert.equal(retargeted.uses[1].as, 'places:brisbane-town');
  assert.notEqual(retargeted.binding.uses, binding('event').binding.uses);
  const menu = binding('menu').uses;
  const refs = INPUTS.rows.menu.filter((row) => row.origin !== null).length;
  assert.equal(menu.filter((use) => use.via === 'origin').length, refs, 'a null ref has no child row');
  assert.equal(binding('event-picture').uses.length, 1, 'no ref rendered, no child row');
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
  const site = siteOf(lib, INPUTS.sites.a);
  const version = (name, rows) =>
    lib.collectionVersion(site.models.get(site.collections.get(name).model), site.collections.get(name), rows).record;
  const rows = INPUTS.rows.places;
  const [before, after] = [version('places', rows), version('places', [...rows].reverse())];
  assert.equal(before.index, after.index);
  assert.notEqual(before.listing, after.listing);
  assert.equal('index' in version('menu', INPUTS.rows.menu), false);
  const twice = [...rows, { id: 'Sydney', name: 'Sydney' }];
  assert.throws(
    () => version('places', twice),
    (e) => e.code === 'COLLECTION_KEY_DUPLICATE' && /rows 1 and 4/.test(e.message),
  );
});

test('project: public fields only, localized by language, json cut to its paths', T, () => {
  const site = siteOf(lib, INPUTS.sites.b);
  const event = site.models.get('event');
  const row = INPUTS.rows.events[1];
  const at = (language) => lib.project(event, row, ['title'], { language, defaultLanguage: 'en' }).title;
  assert.equal(at('de-CH'), 'Queensland wird eine eigene Kolonie');
  assert.equal(at('ka'), 'Queensland becomes a separate colony', 'the default language');
  assert.throws(
    () => lib.project(event, row, ['picture'], INPUTS.options),
    (e) => e.code === 'COLLECTION_NOT_PUBLIC',
  );
  assert.throws(
    () => lib.project(event, row, ['ready'], INPUTS.options),
    (e) => e.code === 'COLLECTION_NOT_PUBLIC',
  );
  const value = { mon: '9-17', sun: null, note: 'private' };
  assert.deepEqual({ ...lib.cutJson(value, ['/mon', '/sun', '/tue']) }, { mon: '9-17', sun: null });
});

test('the keep-binding rule: byte-identical uses and fitting rules, or the current versions', T, () => {
  const bytes = (name) => lib.usesRecordBytes(binding(name).uses);
  const rules = [{ bound: 'sha256:' + 'a'.repeat(64), compiling: 'sha256:' + 'a'.repeat(64) }];
  const changed = [{ bound: 'sha256:' + 'a'.repeat(64), compiling: 'sha256:' + 'b'.repeat(64) }];
  assert.equal(lib.keepsBinding({ previousUses: bytes('event'), currentUses: bytes('event'), rules }), true);
  assert.equal(
    lib.keepsBinding({ previousUses: bytes('event'), currentUses: bytes('event-retargeted'), rules }),
    false,
  );
  assert.equal(lib.keepsBinding({ previousUses: bytes('event'), currentUses: bytes('event'), rules: changed }), false);
});

test('a binding names exactly the collections its uses name', T, () => {
  const uses = binding('event').uses;
  const versions = binding('event').binding.versions;
  assert.deepEqual(Object.keys(versions).sort(), ['events', 'places']);
  assert.throws(() => lib.entityBinding(uses, { events: versions.events }), /collections the uses name/);
  const orphan = [{ ...uses[1] }];
  assert.throws(() => lib.usesRecordBytes(orphan), /child row follows its parent/);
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
