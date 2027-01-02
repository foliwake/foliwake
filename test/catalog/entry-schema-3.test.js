// The third schema of journal entries (docs/contracts/media-catalog.md §3): `/3` is `/2` and the kind `video`. An entry
// has it only for a version of a video that it creates or adds: by its changes, never by what an item is, so a catalog
// without videos is written byte for byte as before. Held to the vectors of `video.json` with both readers, then to
// what the engine's writer makes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { entryKey, newItemId } from '../../dist/catalog/index.js';
import { buildCandidate } from '../../dist/catalog/journal/candidate.js';
import { Replay } from '../../dist/catalog/journal/replay.js';
import { schemaOf } from '../../dist/catalog/rules/entry-shape.js';
import { KINDS_1, KINDS_2, KINDS_3 } from '../../dist/catalog/rules/kinds.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { ENTRIES, SCOPE, T, assertVector, vector } from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import { catalogOf, createPicture, freshScope, recordAt, request, tipOf, writeCandidate } from './journal-helpers.js';
import { schemaOf as referenceSchemaOf } from './reference-entry.js';

const recordsOf = ({ entries }) => entries.map(({ record }) => record);
const MIXED = vector('mixed.json');
const VIDEO = vector('video.json');
const BEFORE = [...ENTRIES, ...recordsOf(MIXED)];
const ADDED = recordsOf(VIDEO);
const CHAIN = [...BEFORE, ...ADDED];

/** The engine's replay at the end of `entries`, where a writer goes on. */
function replayed(entries) {
  const replay = new Replay(SCOPE);
  for (const entry of entries) replay.apply(entry);
  return replay;
}

const isVideo = ({ version }) => version?.ext === 'mp4';

test('the vectors go on from the chain of both earlier schemas, and use each of the three', T, () => {
  for (const each of [...VIDEO.entries, ...VIDEO.stops]) assertVector(each);
  assert.equal(ADDED[0].prev, digestRecord(BEFORE.at(-1)));
  assert.deepEqual([...new Set(ADDED.map(({ schema }) => schema))].sort(), [
    'catalog-entry/1',
    'catalog-entry/2',
    'catalog-entry/3',
  ]);
});

test('an entry has the third schema exactly when it creates or adds a version of a video', T, () => {
  for (const { schema, changes } of CHAIN) {
    assert.equal(schemaOf(changes), schema);
    assert.equal(referenceSchemaOf(changes), schema);
    assert.equal(schema === 'catalog-entry/3', changes.some(isVideo), JSON.stringify(changes));
  }
});

test('the writer makes the very bytes of every entry of the vectors, of the earlier schemas too', T, () => {
  for (const [index, entry] of CHAIN.entries()) {
    if (index === 0) continue; // the opening, which a bootstrap makes
    const { request: asked, changes } = entry;
    const made = buildCandidate(replayed(CHAIN.slice(0, index)), { request: asked, changes });
    assert.ok(canonicalBytes(made).equals(canonicalBytes(entry)), `entry ${index + 1}`);
  }
});

test('the kinds of a schema never change, and each table has those before it', () => {
  const extsOf = (kinds) => [...kinds.values()].flatMap(({ exts }) => exts);
  const first = ['geojson', 'mp3', 'csv', 'json', 'txt', 'fwix', 'jpg', 'png', 'webp', 'gif', 'avif'];
  assert.deepEqual(extsOf(KINDS_1), first);
  assert.deepEqual(extsOf(KINDS_2), [...first, 'fwdl']);
  assert.deepEqual(extsOf(KINDS_3), [...first, 'fwdl', 'mp4']);
});

for (const { name, replay, IntegrityError } of IMPLEMENTATIONS) {
  describe(name, () => {
    test('a chain of three schemas gives the listed state, and each entry the listed result', T, () => {
      const state = replay(SCOPE, CHAIN);
      assert.deepEqual(state.items, VIDEO.state.items);
      assert.equal(digestRecord(state), VIDEO.state.digest);
      for (const { case: what, result, reason, record } of VIDEO.entries) {
        const kept = state.requests[record.request.id];
        assert.deepEqual([kept.result, kept.reason ?? null], [result, reason], what);
      }
    });

    test('a video in an entry of an earlier schema, and a malformed one of the third, stop the replay', T, () => {
      for (const { case: what, record } of VIDEO.stops) {
        assert.throws(() => replay(SCOPE, [...BEFORE, record]), IntegrityError, what);
      }
    });

    test('whatever the earlier schemas say means the same in the third', T, () => {
      const chain = [];
      for (const entry of BEFORE) {
        const prev = chain.length === 0 ? null : digestRecord(chain.at(-1));
        chain.push({ ...entry, prev, schema: 'catalog-entry/3' });
      }
      assert.deepEqual(replay(SCOPE, chain).items, replay(SCOPE, BEFORE).items);
    });
  });
}

const T_ENGINE = { timeout: 30_000 };
let made = 0;
const versionOf = (ext, more = {}) => {
  made += 1;
  return { sha256: String(made).padStart(64, '0'), ext, bytes: 100, class: 'media', ...more };
};
const create = (item, kind, at, version) => ({ op: 'item.create', item, kind, path: at, title: at, version });

test('the writer chooses by the changes of a request, never by the item it changes', T_ENGINE, async () => {
  const store = createMemoryStore();
  const scope = freshScope();
  const catalog = catalogOf(store, scope);
  const [film, kept] = [newItemId(scope), newItemId(scope)];
  const on = (op, item, rev, more = {}) => ({ op, item, expect: { rev }, ...more });
  const mp4AsFile = () => versionOf('fwdl', { original: 'mp4' });
  const commits = [
    [[create(kept, 'file', 'films/kept', mp4AsFile())], 'catalog-entry/2'],
    [[create(film, 'video', 'films/turn', versionOf('mp4'))], 'catalog-entry/3'],
    [[on('item.edit', film, 1, { set: { title: 'The turn' } })], 'catalog-entry/1'],
    [[on('item.move', film, 2, { to: 'films/left-turn' })], 'catalog-entry/1'],
    [[on('item.trash', film, 3)], 'catalog-entry/2'],
    [[on('item.restore', film, 4)], 'catalog-entry/2'],
    [[on('version.add', film, 5, { version: versionOf('mp4') })], 'catalog-entry/3'],
    [[on('version.add', kept, 1, { version: mp4AsFile() })], 'catalog-entry/2'],
    [[createPicture(scope, 'films/still')], 'catalog-entry/1'],
    [[on('item.trash', kept, 2), on('version.add', film, 6, { version: versionOf('mp4') })], 'catalog-entry/3'],
  ];
  for (const [changes, schema] of commits) {
    await catalog.commit(request(changes));
    assert.equal((await tipOf(store)).entry.schema, schema, changes.map(({ op }) => op).join());
  }
  const { items } = (await catalogOf(store, scope).read()).state;
  assert.deepEqual([items[film].kind, items[film].versions.length], ['video', 3]);
  assert.deepEqual([items[kept].kind, items[kept].state], ['file', 'trashed']);
});

test('a video that a stopped writer left uncommitted is adopted as it is by the next writer', T_ENGINE, async () => {
  const store = createMemoryStore();
  const scope = freshScope();
  await catalogOf(store, scope).commit(request([createPicture(scope, 'films/still')]));
  const film = newItemId(scope);
  const left = await writeCandidate(store, scope, [create(film, 'video', 'films/turn', versionOf('mp4'))]);
  assert.equal(left.schema, 'catalog-entry/3');
  await catalogOf(store, scope).commit(request([createPicture(scope, 'films/other', 2)]));
  const { root, entry } = await tipOf(store);
  assert.equal(entry.schema, 'catalog-entry/1');
  const adopted = await recordAt(store, entryKey(root.epoch, left.seq));
  assert.ok(canonicalBytes(adopted).equals(canonicalBytes(left)));
  assert.equal(entry.prev, digestRecord(left));
});

test('a writer that does not know the schema of an uncommitted entry stops, and moves nothing', T_ENGINE, async () => {
  const store = createMemoryStore();
  const scope = freshScope();
  await catalogOf(store, scope).commit(request([createPicture(scope, 'films/still')]));
  const before = await tipOf(store);
  // What an engine before `/3` meets in a video, this engine meets in a schema of later.
  const later = (entry) => ({ ...entry, schema: 'catalog-entry/5' });
  const left = await writeCandidate(store, scope, [createPicture(scope, 'films/new', 2)], { edit: later });
  const refused = catalogOf(store, scope).commit(request([createPicture(scope, 'films/other', 3)]));
  await assert.rejects(refused, { code: 'CATALOG_INTEGRITY' });
  assert.deepEqual((await tipOf(store)).root, before.root);
  assert.deepEqual(await recordAt(store, entryKey(before.root.epoch, left.seq)), left, 'it is not written over');
});

test('a video and a file with its bytes stay apart: neither takes a version of the other', T_ENGINE, async () => {
  const store = createMemoryStore();
  const scope = freshScope();
  const catalog = catalogOf(store, scope);
  const [film, kept] = [newItemId(scope), newItemId(scope)];
  const same = versionOf('mp4');
  const asFile = { ...same, ext: 'fwdl', original: 'mp4' };
  await catalog.commit(request([create(kept, 'file', 'films/kept', asFile)]));
  await catalog.commit(request([create(film, 'video', 'films/turn', same)]));
  for (const [item, version] of [
    [kept, same],
    [film, asFile],
  ]) {
    const change = { op: 'version.add', item, expect: { rev: 1 }, version };
    await assert.rejects(catalog.commit(request([change])), { code: 'CATALOG_KIND_DIFFERS' });
  }
  await catalog.commit(request([{ op: 'item.trash', item: kept, expect: { rev: 1 } }]));
  const again = create(newItemId(scope), 'video', 'films/kept', same);
  await assert.rejects(catalog.commit(request([again])), { code: 'CATALOG_NAME_TAKEN' });
});
