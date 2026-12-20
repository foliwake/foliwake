// Shared fixtures of the structured-content tests: a valid model and collection, edited per test, and a check that
// a refusal has its code, its JSON path and its rule.
import assert from 'node:assert/strict';

import { parseCollection, parseModel } from '@foliwake/tabular-core';

/** The model `event` of the contract's example; `change` edits it before it is written as JSON. */
export function eventModel(change = (m) => m) {
  const model = {
    schema: 'foliwake-model/1',
    label: { en: 'Historical event' },
    key: 'id',
    fields: [
      { name: 'id', type: 'string', public: true },
      { name: 'year', type: 'int', required: true, public: true, label: { en: 'Year' } },
      { name: 'title', type: 'string', required: true, public: true, localized: true },
      { name: 'place', type: 'ref', collection: 'places', public: true },
      { name: 'picture', type: 'file', kinds: ['image'], public: true },
      { name: 'ready', type: 'bool' },
    ],
    display: { label: 'title', title: 'year' },
  };
  return change(model);
}

/** A model with fields edited: `fields(list)` returns the new list. */
export function withFields(fields) {
  return (m) => ({ ...m, fields: fields(m.fields) });
}

/** The field at `index` merged with `extra` (an `undefined` member is removed). */
export function editField(index, extra) {
  return withFields((fields) => fields.map((f, i) => (i === index ? { ...f, ...extra } : f)));
}

export function placeModel(change = (m) => m) {
  return change({
    schema: 'foliwake-model/1',
    key: 'id',
    fields: [
      { name: 'id', type: 'string', public: true },
      { name: 'name', type: 'string', required: true, public: true },
    ],
    display: { label: 'name' },
  });
}

/** The collection `events` of the contract's example. */
export function eventsCollection(change = (c) => c) {
  return change({
    schema: 'foliwake-collection/1',
    model: 'event',
    from: { source: 'drive', path: 'Data/Events', tab: 'Events' },
    fields: { id: 'ID', title: 'Title', place: 'Place', ready: 'Ready?' },
    rows: { when: { field: 'ready', equals: true } },
  });
}

export function placesCollection(change = (c) => c) {
  return change({
    schema: 'foliwake-collection/1',
    model: 'place',
    from: { source: 'content', path: 'data/places.json' },
    rows: { acknowledge: 'every row of places is public' },
  });
}

export const modelOf = (json, name = 'event') => parseModel(name, JSON.stringify(json));
export const collectionOf = (json, name = 'events') => parseCollection(name, JSON.stringify(json));

/** The run throws a TabularError with this code and JSON path, whose message matches `rule`. */
export function refused(run, code, path, rule) {
  assert.throws(run, (error) => {
    assert.equal(error.code, code, error.message);
    assert.equal(error.path, path, error.message);
    assert.match(error.message, rule);
    return true;
  });
}
