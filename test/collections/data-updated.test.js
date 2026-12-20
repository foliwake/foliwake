// "Data updated" (structured-content.md §6.6) on the golden vectors of E0: a page's own uses are compared with the
// current versions, parent uses only. A changed or removed `ref` target marks the reference the page wrote; the key
// of a child row, which comes from a stored entity, is never reported.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { collectionVersion, parseCollection, parseModel } from '@foliwake/tabular-core';

import { dataUpdated } from '../../dist/collections/data-updated.js';

const T = { timeout: 30_000 };
const VECTORS = new URL('../../packages/tabular-core/vectors/structured/', import.meta.url);
const json = async (name) => JSON.parse(await readFile(new URL(name, VECTORS), 'utf8'));

function derivedCollection(site, name, rows) {
  const collection = parseCollection(name, JSON.stringify(site.collections[name]));
  const model = parseModel(collection.model, JSON.stringify(site.models[collection.model]));
  const version = collectionVersion(model, collection, rows);
  const keyed = new Map(rows.map((row) => [row[model.key], row]));
  const derived = { version, derivation: null, table: null, mapping: null };
  return [name, { kind: 'derived', name, model, collection, derived, entities: new Map([['', keyed]]) }];
}

async function fixture() {
  const inputs = await json('inputs.json');
  const expected = await json('expected.json');
  const vector = expected.bindings.find((b) => b.uses.some((use) => use.via !== undefined));
  const site = inputs.sites[inputs.uses.find((use) => use.name === vector.name).site];
  const entities = (places) => ({
    collections: new Map([
      derivedCollection(site, 'events', inputs.rows.events),
      derivedCollection(site, 'places', places),
    ]),
    defaultLanguage: inputs.options.defaultLanguage,
  });
  return { vector, places: inputs.rows.places, entities, language: inputs.options.language };
}

test(
  'a page with a child row: unchanged, then its target renamed or removed, marks only the written reference',
  T,
  async () => {
    const { vector, places, entities, language } = await fixture();
    const parent = vector.uses.find((use) => use.via === undefined);
    const child = vector.uses.find((use) => use.via !== undefined);
    assert.notEqual(parent.as, child.as);

    const same = dataUpdated(vector.uses, entities(places), language);
    assert.deepEqual(same, { updated: false, changed: [], removed: [], unavailable: [] });

    const key = child.as.slice(child.as.indexOf(':') + 1);
    const renamed = places.map((row) => (row.id === key ? { ...row, name: `${row.name}, renamed` } : row));
    assert.deepEqual(dataUpdated(vector.uses, entities(renamed), language), {
      updated: true,
      changed: [parent.as],
      removed: [],
      unavailable: [],
    });

    const removed = dataUpdated(vector.uses, entities(places.filter((row) => row.id !== key)), language);
    assert.deepEqual(removed.changed, [parent.as]);
    assert.ok(!JSON.stringify(removed).includes(child.as), 'the child key is never reported');
  },
);
