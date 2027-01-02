// The fourth schema of journal entries (docs/contracts/media-catalog.md §3): `/4` is `/3` with `svg` among the formats
// of a picture. An entry has it only for a version that is an SVG, so a catalog without one is written byte for byte as
// before. Held to the vectors of `svg.json` with both readers, then to what the engine's writer makes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { newItemId } from '../../dist/catalog/index.js';
import { buildCandidate } from '../../dist/catalog/journal/candidate.js';
import { Replay } from '../../dist/catalog/journal/replay.js';
import { schemaOf } from '../../dist/catalog/rules/entry-shape.js';
import { KINDS_3, KINDS_4 } from '../../dist/catalog/rules/kinds.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { ENTRIES, SCOPE, T, assertVector, vector } from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import { catalogOf, createPicture, freshScope, request, tipOf } from './journal-helpers.js';
import { schemaOf as referenceSchemaOf } from './reference-entry.js';

const recordsOf = ({ entries }) => entries.map(({ record }) => record);
const SVG = vector('svg.json');
const BEFORE = [...ENTRIES, ...recordsOf(vector('mixed.json')), ...recordsOf(vector('video.json'))];
const ADDED = recordsOf(SVG);
const CHAIN = [...BEFORE, ...ADDED];

const isSvg = ({ version }) => version?.ext === 'svg';

test('the vectors go on from the chain of the three earlier schemas, and use each of the four', T, () => {
  for (const each of [...SVG.entries, ...SVG.stops]) assertVector(each);
  assert.equal(ADDED[0].prev, digestRecord(BEFORE.at(-1)));
  const schemas = new Set(CHAIN.map(({ schema }) => schema));
  assert.deepEqual(
    [...schemas].sort(),
    [1, 2, 3, 4].map((n) => `catalog-entry/${n}`),
  );
});

test('an entry has the fourth schema exactly when it brings an SVG picture, and the writer makes its bytes', T, () => {
  for (const [index, entry] of CHAIN.entries()) {
    const { schema, changes } = entry;
    assert.equal(schemaOf(changes), schema);
    assert.equal(referenceSchemaOf(changes), schema);
    assert.equal(schema === 'catalog-entry/4', changes.some(isSvg), JSON.stringify(changes));
    if (index < BEFORE.length) continue;
    const replay = new Replay(SCOPE);
    for (const earlier of CHAIN.slice(0, index)) replay.apply(earlier);
    const made = buildCandidate(replay, { request: entry.request, changes });
    assert.ok(canonicalBytes(made).equals(canonicalBytes(entry)), `entry ${index + 1}`);
  }
});

test('the table of the fourth schema has that of the third, and one more format of a picture', () => {
  const asObject = (kinds) => Object.fromEntries(kinds);
  const { image, ...others } = asObject(KINDS_4);
  const { image: before, ...othersBefore } = asObject(KINDS_3);
  assert.deepEqual(others, othersBefore);
  assert.deepEqual(image, { ...before, exts: [...before.exts, 'svg'] });
  assert.ok(!before.exts.includes('svg'), 'the earlier table never changes');
});

for (const { name, replay, IntegrityError } of IMPLEMENTATIONS) {
  describe(name, () => {
    test('a chain of four schemas gives the listed state, and each entry the listed result', T, () => {
      const state = replay(SCOPE, CHAIN);
      assert.deepEqual(state.items, SVG.state.items);
      assert.equal(digestRecord(state), SVG.state.digest);
      for (const { case: what, result, reason, record } of SVG.entries) {
        const kept = state.requests[record.request.id];
        assert.deepEqual([kept.result, kept.reason ?? null], [result, reason], what);
      }
    });

    test('an SVG picture in an entry of an earlier schema, and a malformed one, stop the replay', T, () => {
      for (const { case: what, record } of SVG.stops) {
        assert.throws(() => replay(SCOPE, [...BEFORE, record]), IntegrityError, what);
      }
    });
  });
}

test('the writer goes back to the first schema after an SVG picture', { timeout: 30_000 }, async () => {
  const store = createMemoryStore();
  const scope = freshScope();
  const catalog = catalogOf(store, scope);
  const item = newItemId(scope);
  const version = { sha256: 'a'.repeat(64), ext: 'svg', bytes: 100, class: 'private' };
  const commits = [
    [{ op: 'item.create', item, kind: 'image', path: 'signs/stop', title: 'Stop', version }, 'catalog-entry/4'],
    [{ op: 'item.edit', item, expect: { rev: 1 }, set: { title: 'Halt' } }, 'catalog-entry/1'],
    [createPicture(scope, 'signs/go'), 'catalog-entry/1'],
  ];
  for (const [change, schema] of commits) {
    await catalog.commit(request([change]));
    assert.equal((await tipOf(store)).entry.schema, schema, change.op);
  }
});
