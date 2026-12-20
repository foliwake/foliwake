// `sources.push` carries files (file-layer slice 4d): besides pages and images, a push from a project folder takes
// data files of every kind, companion records and sidecars (`.json`), companion files (`.zip`) and pointer files
// (`.ptr`); never a type a browser runs, and never a field of its own beside path and data (no client may say a
// file is pointer-backed: the engine decides that from the pointer files it reads).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pushInput, pushedPath } from '../../dist/core/sources/push-schema.js';

const takes = (file) => pushedPath.safeParse(file).success;

test('a push takes data files, records, companions and pointers', () => {
  for (const file of ['a.md', 'img/a.png', 'data/x.geojson', 'audio/t.mp3', 'audio/t.mp3.ptr', 'data/x.csv']) {
    assert.equal(takes(file), true, file);
  }
  for (const file of ['data/x.geojson.companions.json', 'data/x.shp.zip', 'audio/t.mp3.source.json']) {
    assert.equal(takes(file), true, file);
  }
});

test('a push takes the table files a collection may name, whatever the site takes as data files', () => {
  for (const file of ['data/events.csv', 'data/events.json', 'data/events.jsonl', 'data/EVENTS.JSONL']) {
    assert.equal(takes(file), true, file);
  }
  for (const file of ['data/events.ndjson', 'data/events.tsv', 'data/.events.jsonl', 'data/../events.jsonl']) {
    assert.equal(takes(file), false, file);
  }
});

test('a push refuses types a browser runs, hidden names and climbing paths', () => {
  for (const file of ['a.html', 'a.js', 'a.svg', 'a.exe', '.hidden.mp3', 'a/../b.mp3', 'ptr']) {
    assert.equal(takes(file), false, file);
  }
});

test('a pushed file has a path and data only: a pointer flag is refused', () => {
  const file = { path: 'audio/t.mp3.ptr', data: 'e30=' };
  const input = { site: 'acme', source: 'content', expect: { selected: null } };
  assert.equal(pushInput.safeParse({ ...input, files: [file] }).success, true);
  assert.equal(pushInput.safeParse({ ...input, files: [{ ...file, pointer: true }] }).success, false);
});
