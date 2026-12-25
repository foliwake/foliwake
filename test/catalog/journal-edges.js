// Edge cases of the catalog journal that every store must hold, beside the conformance suite (journal-conformance.js):
// reads are copies, the scope, the options and the first request are checked before the store is touched, and a
// founding root that never lands leaves a bootstrap that the next commit resumes.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';

import { EPOCH_KEY, GENESIS_KEY } from '../../dist/catalog/index.js';
import { openCatalog } from '../../dist/catalog/journal/catalog.js';
import {
  ROOT_KEY,
  addPicture,
  catalogOf,
  createPicture,
  delegate,
  freshScope,
  recordAt,
  request,
} from './journal-helpers.js';

const codeOf = (code) => (error) => error?.code === code;

/** A view of `store` whose create-only writes of the root never land, and say so. */
function rootNeverLands(store) {
  const putCreateOnly = async (key, bytes, type, options) => {
    if (ROOT_KEY.test(key)) throw new StoreError('unavailable', `test: ${key} not written`);
    return store.putCreateOnly(key, bytes, type, options);
  };
  return { ...delegate(store), putCreateOnly };
}

export function defineJournalEdges(fresh, { timeout = 120_000 } = {}) {
  const T = { timeout };

  test('a read is a copy: changing it, or the scope given, changes no later commit or answer', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const catalog = openCatalog({ store, scope });
    const create = createPicture(scope, 'signals/arm-left');
    await catalog.commit(request([create]));
    const site = scope.site;
    scope.site = 'changed-after-opening';
    const read = await catalog.read();
    read.state.items[create.item].rev = 7;
    read.state.items[create.item].aliases.push('stolen/path');
    const fake = request([addPicture(create.item, 1)]);
    read.state.requests[fake.id] = { seq: 9, payload: digestRecord(fake.changes), result: 'applied' };
    await assert.rejects(catalog.commit(request([addPicture(create.item, 7)])), codeOf('CATALOG_ITEM_CHANGED'));
    assert.deepEqual(await catalog.commit(fake), { result: 'applied', seq: 3 }, 'written, not taken from the copy');
    const again = (await catalog.read()).state;
    const fromStore = (await catalogOf(store, { ...scope, site }).read()).state;
    assert.equal(digestRecord(again), digestRecord(fromStore));
    assert.deepEqual(again.items[create.item].aliases, []);
  });

  test('a scope with another field, or a budget out of range, is refused before the store is touched', T, async () => {
    const { store } = fresh();
    assert.throws(() => openCatalog({ store, scope: { ...freshScope(), other: 1 } }), codeOf('CATALOG_SCOPE_INVALID'));
    for (const budgets of [{ commitMs: -1 }, { reserveMs: 40_000 }, { lostRounds: 0 }, { retries: Number.NaN }]) {
      assert.throws(() => openCatalog({ store, scope: freshScope(), budgets }), codeOf('CATALOG_OPTIONS_INVALID'));
    }
    assert.equal(await recordAt(store, EPOCH_KEY), null);
  });

  test('a refused first request leaves an empty store empty', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const unknown = addPicture('as_0f6d4n9b5c1x7q2m8k3v', 1);
    await assert.rejects(catalogOf(store, scope).commit(request([unknown])), codeOf('CATALOG_UNKNOWN_ITEM'));
    assert.equal(await recordAt(store, GENESIS_KEY), null, 'no journal was started');
    assert.equal((await catalogOf(store, scope).commit(request([createPicture(scope, 'a/b')]))).seq, 2);
  });

  test('a founding root that never lands: CATALOG_BUSY, submitted false; the next commit resumes', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const budgets = { commitMs: 1_000, reserveMs: 300, backoffMs: 1, backoffMaxMs: 5 };
    const first = request([createPicture(scope, 'a/b')]);
    await assert.rejects(catalogOf(rootNeverLands(store), scope, { budgets }).commit(first), (error) => {
      return error.code === 'CATALOG_BUSY' && error.details.submitted === false;
    });
    const genesis = await recordAt(store, GENESIS_KEY);
    assert.ok(genesis, 'genesis and its opening were written');
    assert.deepEqual(await catalogOf(store, scope).commit(first), { result: 'applied', seq: 2 });
    assert.equal((await recordAt(store, EPOCH_KEY)).epoch, genesis.epoch);
  });
}
