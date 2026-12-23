// The conformance suite of the catalog journal (docs/contracts/media-catalog.md §2–§4), shared by every store:
// races, lost replies, one request in two processes, void entries, integrity stops, clocks, the head, epochs and a
// rebuild from an empty cache. `fresh()` gives `{store, second}` over a part of the store no other test uses:
// `second` is an independent client of the same data (a second process).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, entryKey, headKey, newRequestId, requestTime } from '../../dist/catalog/index.js';
import {
  addPicture,
  catalogOf,
  chainOf,
  createPicture,
  freshScope,
  losingReplies,
  recordAt,
  request,
  setHead,
  writeRaw,
} from './journal-helpers.js';

const MINUTE = 60_000;

/** A journal with one picture: its scope, a catalog, the item id. */
async function withPicture(store, path = 'signals/arm-left') {
  const scope = freshScope();
  const catalog = catalogOf(store, scope);
  const create = createPicture(scope, path);
  assert.equal((await catalog.commit(request([create]))).result, 'applied');
  return { scope, catalog, item: create.item };
}

const codeOf = (code) => (error) => error?.code === code;

export function defineJournalConformance(fresh, { timeout = 120_000, races = 1000 } = {}) {
  const T = { timeout };

  test('the first commit opens an epoch; epoch.json names it and its opening; keys carry the epoch', T, async () => {
    const { store } = fresh();
    const { scope } = await withPicture(store);
    const epoch = await recordAt(store, EPOCH_KEY);
    const [opening, created] = await chainOf(store, scope);
    assert.match(epoch.epoch, /^ep_[0-9a-hjkmnp-tv-z]{20}$/);
    assert.deepEqual(epoch, {
      schema: 'catalog-epoch/1',
      scope,
      epoch: epoch.epoch,
      generation: 1,
      previous: null,
      opening: { seq: 1, entry: opening.digest },
    });
    assert.deepEqual(opening.entry.changes, [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }]);
    assert.equal(created.entry.epoch, epoch.epoch);
    assert.ok((await store.get(entryKey(epoch.epoch, 2))).status === 'ok', 'catalog/v1/journal/<epoch>/<seq>');
    assert.deepEqual(await recordAt(store, headKey(epoch.epoch)), {
      schema: 'catalog-head/1',
      epoch: epoch.epoch,
      seq: 2,
      snapshot: null,
    });
  });

  test('create, version, edit and move: the state the contract gives; a move back onto an alias swaps', T, async () => {
    const { store, second } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    await catalog.commit(request([addPicture(item, 1)]));
    const set = { title: 'Arm signal', tags: ['signals', 'maneuvers'], fields: { alt: { en: 'A left turn.' } } };
    await catalog.commit(request([{ op: 'item.edit', item, expect: { rev: 2 }, set }]));
    await catalog.commit(request([{ op: 'item.move', item, expect: { rev: 3 }, to: 'maneuvers/arm-left' }]));
    const moved = (await catalogOf(second, scope).read()).state.items[item];
    assert.deepEqual(
      [moved.path, moved.aliases, moved.tags, moved.rev, moved.current],
      ['maneuvers/arm-left', ['signals/arm-left'], ['maneuvers', 'signals'], 4, 2],
    );
    await catalog.commit(request([{ op: 'item.move', item, expect: { rev: 4 }, to: 'signals/arm-left' }]));
    const back = (await catalog.read()).state.items[item];
    assert.deepEqual([back.path, back.aliases], ['signals/arm-left', ['maneuvers/arm-left']]);
  });

  test('a name of another item is refused before anything is written: its path or its alias', T, async () => {
    const { store } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    await catalog.commit(request([{ op: 'item.move', item, expect: { rev: 1 }, to: 'signals/arm-right' }]));
    const before = (await catalog.read()).state.seq;
    await assert.rejects(catalog.commit(request([createPicture(scope, 'signals/arm-right', 3)])), (error) => {
      return error.code === 'CATALOG_NAME_TAKEN' && error.details.holder === item;
    });
    await assert.rejects(catalog.commit(request([createPicture(scope, 'signals/arm-left', 4)])), (error) => {
      return error.code === 'CATALOG_NAME_IS_ALIAS' && error.details.holder === item;
    });
    assert.equal((await catalog.read()).state.seq, before, 'nothing was written');
  });

  test(`two writers on two clients racing ${races} changes: every one applied, once, in one chain`, T, async () => {
    const { store, second } = fresh();
    const scope = freshScope();
    const writers = [catalogOf(store, scope), catalogOf(second, scope)];
    const run = async (catalog, w) => {
      const answers = [];
      for (let n = 0; n < races / 2; n += 1) {
        answers.push(await catalog.commit(request([createPicture(scope, `race/w${w}-${n}`, n)])));
      }
      return answers;
    };
    const answers = (await Promise.all(writers.map(run))).flat();
    assert.ok(answers.every((answer) => answer.result === 'applied'));
    assert.equal(new Set(answers.map((answer) => answer.seq)).size, races, 'one entry per change');
    const { state, failure } = await catalogOf(store, scope).read();
    assert.equal(failure, null);
    assert.equal(Object.keys(state.items).length, races);
    assert.equal(state.seq, races + 1);
  });

  test('two writers from one revision: one applied, the other refused with the item as it is now', T, async () => {
    const { store, second } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    const other = catalogOf(second, scope);
    await other.read();
    const results = await Promise.allSettled([
      catalog.commit(request([addPicture(item, 1, 5)])),
      other.commit(request([addPicture(item, 1, 6)])),
    ]);
    const refused = results.filter((result) => result.status === 'rejected');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.code, 'CATALOG_ITEM_CHANGED');
    assert.equal(refused[0].reason.details.item.rev, 2);
    assert.equal((await catalog.read()).state.items[item].versions.length, 2);
  });

  for (const when of ['after', 'before']) {
    test(`a lost reply ${when} the entry landed: one entry, answered applied`, T, async () => {
      const { store } = fresh();
      const { scope, item } = await withPicture(store);
      const lossy = losingReplies(store, { when });
      const answer = await catalogOf(lossy, scope).commit(request([addPicture(item, 1)]));
      assert.equal(lossy.state.lost.length, 1);
      assert.deepEqual(answer, { result: 'applied', seq: 3 });
      const { state } = await catalogOf(store, scope).read();
      assert.equal(state.seq, 3);
      assert.equal(state.items[item].current, 2);
    });
  }

  test('one request sent to two processes: one entry, both answered with it', T, async () => {
    const { store, second } = fresh();
    const { scope, item } = await withPicture(store);
    const same = request([addPicture(item, 1)]);
    const answers = await Promise.all([catalogOf(store, scope).commit(same), catalogOf(second, scope).commit(same)]);
    assert.deepEqual(answers, [
      { result: 'applied', seq: 3 },
      { result: 'applied', seq: 3 },
    ]);
    assert.equal((await catalogOf(store, scope).read()).state.seq, 3);
  });

  test('two requests with one id and different payloads racing: one applied, the other reused', T, async () => {
    const { store, second } = fresh();
    const { scope, item } = await withPicture(store);
    const id = newRequestId(requestTime(new Date()));
    const results = await Promise.allSettled([
      catalogOf(store, scope).commit(request([addPicture(item, 1, 7)], { id })),
      catalogOf(second, scope).commit(request([addPicture(item, 1, 8)], { id })),
    ]);
    assert.deepEqual(results.map((result) => result.value?.result ?? result.reason.code).sort(), [
      'CATALOG_REQUEST_REUSED',
      'applied',
    ]);
  });

  test('a void entry in the middle: its caller is told void, and the next change applies', T, async () => {
    const { store } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    const stale = [addPicture(item, 7)];
    const id = newRequestId(requestTime(new Date()));
    await writeRaw(store, scope, stale, { id, at: requestTime(new Date()) });
    const told = await catalogOf(store, scope).commit({ ...request(stale), id });
    assert.deepEqual(told, { result: 'void', reason: 'item-changed', seq: 3 });
    assert.deepEqual(await catalog.commit(request([addPicture(item, 1)])), { result: 'applied', seq: 4 });
  });

  test('a broken prev or another scope stops writes; reads keep the last good state', T, async () => {
    for (const edit of [
      (e) => ({ ...e, prev: e.request.payload }),
      (e) => ({ ...e, scope: { ...e.scope, site: 'x' } }),
    ]) {
      const { store } = fresh();
      const { scope, item } = await withPicture(store);
      await writeRaw(store, scope, [addPicture(item, 1)], { edit });
      const catalog = catalogOf(store, scope);
      const read = await catalog.read();
      assert.match(read.failure, /prev is not the entry before it|another scope/);
      assert.equal(read.state.seq, 2, 'the state after the last good entry');
      await assert.rejects(catalog.commit(request([addPicture(item, 1)])), codeOf('CATALOG_INTEGRITY'));
    }
  });

  test('two machines with different clocks replay one state; admission alone reads the clock', T, async () => {
    const { store, second } = fresh();
    const { scope, item } = await withPicture(store);
    const slow = catalogOf(store, scope, { now: () => new Date(Date.now() - 3 * MINUTE) });
    const fast = catalogOf(second, scope, { now: () => new Date(Date.now() + 3 * MINUTE) });
    await slow.commit(request([addPicture(item, 1)]));
    assert.equal(digestRecord((await slow.read()).state), digestRecord((await fast.read()).state));
    const ahead = requestTime(new Date(Date.now() + 6 * MINUTE));
    await assert.rejects(slow.commit(request([addPicture(item, 2)], { at: ahead })), codeOf('CATALOG_REQUEST_AHEAD'));
    const old = requestTime(new Date(Date.now() - 25 * 60 * MINUTE));
    await assert.rejects(fast.commit(request([addPicture(item, 2)], { at: old })), codeOf('CATALOG_REQUEST_EXPIRED'));
  });

  test('a head behind is a hint the next commit raises; a head ahead is an integrity failure', T, async () => {
    const { store } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    const { epoch } = await recordAt(store, EPOCH_KEY);
    await setHead(store, epoch, 1);
    assert.equal((await catalogOf(store, scope).read()).failure, null);
    await catalog.commit(request([addPicture(item, 1)]));
    assert.equal((await recordAt(store, headKey(epoch))).seq, 3);
    await setHead(store, epoch, 9);
    assert.match((await catalogOf(store, scope).read()).failure, /after the last/);
    await assert.rejects(catalog.commit(request([addPicture(item, 2)])), codeOf('CATALOG_INTEGRITY'));
  });

  test('a reader with an empty cache rebuilds the same state from the store', T, async () => {
    const { store, second } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    await catalog.commit(request([addPicture(item, 1)]));
    const rebuilt = await catalogOf(second, scope).read();
    assert.equal(rebuilt.failure, null);
    assert.equal(digestRecord(rebuilt.state), digestRecord((await catalog.read()).state));
  });
}
