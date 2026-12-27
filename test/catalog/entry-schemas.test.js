// The two schemas of journal entries (docs/contracts/media-catalog.md §3, §4): `/1` keeps its rules for ever, malformed
// entries included; `/2` adds the trash and files of any format; a chain holds both. Held to the vectors of
// `mixed.json` with both readers, then to what the engine's writer makes and adopts.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { entryKey } from '../../dist/catalog/index.js';
import { checkEntryShape } from '../../dist/catalog/rules/entry-shape.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { AUDIO, ENTRIES, IMAGE, JOURNAL, SCOPE, STATE, T, assertVector, rechained, vector } from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import {
  addPicture,
  catalogOf,
  createPicture,
  freshScope,
  recordAt,
  request,
  tipOf,
  writeCandidate,
} from './journal-helpers.js';

const MIXED = vector('mixed.json');
const ADDED = MIXED.entries.map(({ record }) => record);
const CHAIN = [...ENTRIES, ...ADDED];

test('the vectors are one chain of canonical records, with entries of both schemas in turn', T, () => {
  for (const each of [...MIXED.entries, MIXED.pending, ...MIXED.stops]) assertVector(each);
  const schemas = ADDED.map(({ schema }) => schema);
  assert.ok(schemas.lastIndexOf('catalog-entry/1') > schemas.indexOf('catalog-entry/2'), '/1 after /2');
  assert.ok(ENTRIES.every(({ schema }) => schema === 'catalog-entry/1'));
});

for (const { name, replay, IntegrityError } of IMPLEMENTATIONS) {
  describe(name, () => {
    test('a mixed chain gives the listed state, and each entry the listed result', T, () => {
      const state = replay(SCOPE, CHAIN);
      assert.deepEqual(state.items, MIXED.state.items);
      assert.equal(digestRecord(state), MIXED.state.digest);
      for (const { case: what, result, reason, record } of MIXED.entries) {
        const kept = state.requests[record.request.id];
        assert.deepEqual([kept.result, kept.reason ?? null], [result, reason], what);
      }
    });

    test('an entry of /1 left after a tip of /2 is the next entry like any other', T, () => {
      const state = replay(SCOPE, [...CHAIN, MIXED.pending.record]);
      assert.equal(digestRecord(state), MIXED.pending.state.digest);
      assert.equal(state.items[IMAGE].title, 'Adopted');
    });

    test('what is malformed stops the replay, whatever a later schema allows', T, () => {
      for (const { case: what, record } of MIXED.stops) {
        assert.throws(() => replay(SCOPE, [...ENTRIES, record]), IntegrityError, what);
      }
    });

    test('a void entry leaves the item as it was, its revision too', T, () => {
      const trashed = replay(SCOPE, CHAIN.slice(0, ENTRIES.length + 1)).items[IMAGE];
      assert.deepEqual(replay(SCOPE, CHAIN.slice(0, ENTRIES.length + 7)).items[IMAGE], trashed);
      assert.deepEqual([trashed.state, trashed.rev, trashed.trashed.at], ['trashed', 5, ADDED[0].request.at]);
    });

    test('trash and restore change nothing of an item but its state and revision', T, () => {
      const restored = replay(SCOPE, CHAIN).items[IMAGE];
      assert.deepEqual(restored, { ...STATE.record.items[IMAGE], rev: 6 });
      assert.equal(replay(SCOPE, CHAIN).items[AUDIO].state, 'trashed');
    });

    test('the changes of /1 mean the same in an entry of /2', T, () => {
      for (const index of ENTRIES.keys()) {
        const chain = rechained(index, (entry) => ({ ...entry, schema: 'catalog-entry/2' }));
        assert.deepEqual(replay(SCOPE, chain), STATE.record, `entry ${index + 1}`);
      }
    });
  });
}

const T_ENGINE = { timeout: 30_000 };
const trash = (item, rev) => ({ op: 'item.trash', item, expect: { rev } });
const restore = (item, rev) => ({ op: 'item.restore', item, expect: { rev } });

/** A catalog with one picture, at revision 1. */
async function withPicture() {
  const store = createMemoryStore();
  const scope = freshScope();
  const create = createPicture(scope, 'signals/arm-left');
  await catalogOf(store, scope).commit(request([create]));
  return { store, scope, item: create.item };
}

const schemaAtTip = async (store) => (await tipOf(store)).entry.schema;

test('a writer uses /2 only for what /1 cannot say', T_ENGINE, async () => {
  const { store, scope, item } = await withPicture();
  const catalog = catalogOf(store, scope);
  const commits = [
    [addPicture(item, 1), 'catalog-entry/1'],
    [trash(item, 2), 'catalog-entry/2'],
    [restore(item, 3), 'catalog-entry/2'],
    [{ op: 'item.edit', item, expect: { rev: 4 }, set: { title: 'Again' } }, 'catalog-entry/1'],
    [{ op: 'item.move', item, expect: { rev: 5 }, to: 'signals/arm-right' }, 'catalog-entry/1'],
  ];
  for (const [change, schema] of commits) {
    await catalog.commit(request([change]));
    assert.equal(await schemaAtTip(store), schema, change.op);
  }
  await catalog.commit(
    request([{ op: 'item.edit', item, expect: { rev: 6 }, set: { title: 'Last' } }, trash(item, 7)]),
  );
  assert.equal(await schemaAtTip(store), 'catalog-entry/2', 'one change of /2 makes the entry one');
});

test('every entry a writer makes passes the checks of its own schema', T_ENGINE, async () => {
  for (const { record } of [...JOURNAL.entries, ...MIXED.entries]) checkEntryShape(record);
  const { store, scope, item } = await withPicture();
  await catalogOf(store, scope).commit(request([trash(item, 1)]));
  checkEntryShape((await tipOf(store)).entry);
});

test(
  'a pending /1 candidate is adopted before a trash, whose writer then sees the revision moved',
  T_ENGINE,
  async () => {
    const { store, scope, item } = await withPicture();
    const left = await writeCandidate(store, scope, [addPicture(item, 1)]);
    assert.equal(left.schema, 'catalog-entry/1');
    const catalog = catalogOf(store, scope);
    await assert.rejects(catalog.commit(request([trash(item, 1)])), { code: 'CATALOG_ITEM_CHANGED' });
    await catalog.commit(request([trash(item, 2)]));
    const { state } = await catalog.read();
    assert.deepEqual([state.items[item].state, state.items[item].current, state.items[item].rev], ['trashed', 2, 3]);
  },
);

test('a pending trash is adopted by a writer of /1, which is refused for the item in the trash', T_ENGINE, async () => {
  const { store, scope, item } = await withPicture();
  const left = await writeCandidate(store, scope, [trash(item, 1)]);
  const catalog = catalogOf(store, scope);
  await assert.rejects(catalog.commit(request([addPicture(item, 1)])), { code: 'CATALOG_ITEM_CHANGED' });
  const { root, entry } = await tipOf(store);
  assert.ok(canonicalBytes(entry).equals(canonicalBytes(left)), 'the very candidate is committed');
  assert.equal(root.tip.seq, 3);
  await assert.rejects(catalog.commit(request([addPicture(item, 2)])), { code: 'CATALOG_ITEM_TRASHED' });
  assert.equal((await catalog.read()).state.items[item].state, 'trashed');
});

test('a malformed /1 candidate stays evidence of damage, though /2 has its change', T_ENGINE, async () => {
  const { store, scope, item } = await withPicture();
  await writeCandidate(store, scope, [trash(item, 1)], {
    edit: (entry) => ({ ...entry, schema: 'catalog-entry/1' }),
  });
  const refused = catalogOf(store, scope).commit(request([addPicture(item, 1)]));
  await assert.rejects(refused, { code: 'CATALOG_INTEGRITY' });
});

test('trash and restore: refused unwritten when they do not hold, with a code of their own', T_ENGINE, async () => {
  const { store, scope, item } = await withPicture();
  const catalog = catalogOf(store, scope);
  await assert.rejects(catalog.commit(request([restore(item, 1)])), { code: 'CATALOG_SAME_STATE' });
  const sent = request([trash(item, 1)]);
  const first = await catalog.commit(sent);
  assert.deepEqual(await catalog.commit(sent), first, 'the same request has its first answer');
  await assert.rejects(catalog.commit(request([trash(item, 2)])), { code: 'CATALOG_SAME_STATE' });
  await assert.rejects(catalog.commit(request([trash(item, 1)])), { code: 'CATALOG_ITEM_CHANGED' });
  const move = { op: 'item.move', item, expect: { rev: 2 }, to: 'signals/other' };
  await assert.rejects(catalog.commit(request([move])), { code: 'CATALOG_ITEM_TRASHED' });
  await assert.rejects(catalog.commit(request([createPicture(scope, 'signals/arm-left')])), {
    code: 'CATALOG_NAME_TAKEN',
  });
  const { root } = await tipOf(store);
  assert.equal(root.tip.seq, 3);
  assert.equal(await recordAt(store, entryKey(root.epoch, 4)), null, 'no refused request left an entry');
});
