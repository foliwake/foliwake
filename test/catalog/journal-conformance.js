// The conformance suite of the catalog journal (docs/contracts/media-catalog.md §2–§4), shared by every store: the
// founding records, races, lost replies, one request in two processes, void entries, adoption of candidates other
// writers left, a bootstrap raced by three processes, the status of a request in every class, and the validators the
// root relies on. `fresh()` gives `{store, second}` over a part of the store no other test uses: `second` is an
// independent client of the same data (a second process).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  EPOCH_KEY,
  GENESIS_KEY,
  MAX_CHANGES,
  entryKey,
  newRequestId,
  payloadOf,
  requestTime,
} from '../../dist/catalog/index.js';
import {
  addPicture,
  catalogOf,
  createPicture,
  freshScope,
  losingReplies,
  recordAt,
  request,
  writeCandidate,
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

/**
 * Commits `value`, sending it again with its id while the answer is CATALOG_BUSY, as a client does. The protocol
 * gives no fairness between writers: one that keeps committing can make another lose every round until it answers
 * busy. A busy answer is no outcome; sending the same request again must still apply it once.
 */
async function commitUntilAnswered(catalog, value, busy) {
  for (;;) {
    try {
      return await catalog.commit(value);
    } catch (error) {
      if (error?.code !== 'CATALOG_BUSY') throw error;
      busy.count += 1;
    }
  }
}

/** A conditional write over a token, as the root is written: its new token. */
async function swap(store, key, bytes, token) {
  const written = await store.putIfMatch(key, Buffer.from(bytes), token);
  assert.equal(written.status, 'ok');
  return written.token;
}

export function defineJournalConformance(fresh, { timeout = 120_000, races = 1000 } = {}) {
  const T = { timeout };

  test('the first commit founds the journal: entry 1, genesis naming it, the root at generation 2', T, async () => {
    const { store } = fresh();
    const { scope } = await withPicture(store);
    const root = await recordAt(store, EPOCH_KEY);
    const opening = await recordAt(store, entryKey(root.epoch, 1));
    const created = await recordAt(store, entryKey(root.epoch, 2));
    assert.match(root.epoch, /^ep_[0-9a-hjkmnp-tv-z]{20}$/);
    assert.deepEqual(root, {
      schema: 'catalog-epoch/2',
      scope,
      epoch: root.epoch,
      previous: null,
      opening: { seq: 1, entry: digestRecord(opening) },
      generation: 2,
      state: 'active',
      tip: { seq: 2, entry: digestRecord(created) },
      admin: null,
    });
    assert.deepEqual(opening.changes, [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }]);
    const genesis = { schema: 'catalog-genesis/1', scope, epoch: root.epoch, opening: digestRecord(opening) };
    assert.deepEqual(await recordAt(store, GENESIS_KEY), genesis);
    assert.equal(await recordAt(store, `catalog/v1/journal/${root.epoch}/head.json`), null, 'no head');
  });

  test('create, version, edit and move: the state the contract gives; a move back onto an alias swaps', T, async () => {
    const { store, second } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    await catalog.commit(request([addPicture(item, 1)]));
    const set = {
      title: 'Arm signal',
      tags: ['signals', 'maneuvers', 'signals'],
      fields: { alt: { en: 'A left turn.' } },
    };
    await catalog.commit(request([{ op: 'item.edit', item, expect: { rev: 2 }, set }]));
    await catalog.commit(request([{ op: 'item.move', item, expect: { rev: 3 }, to: 'maneuvers/arm-left' }]));
    const moved = (await catalogOf(second, scope).read()).state.items[item];
    assert.deepEqual(
      [moved.path, moved.aliases, moved.tags, moved.rev, moved.current],
      ['maneuvers/arm-left', ['signals/arm-left'], ['maneuvers', 'signals', 'signals'], 4, 2],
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
      return error.code === 'CATALOG_NAME_TAKEN' && error.details.holder === item && error.details.submitted === false;
    });
    await assert.rejects(catalog.commit(request([createPicture(scope, 'signals/arm-left', 4)])), (error) => {
      return error.code === 'CATALOG_NAME_IS_ALIAS' && error.details.holder === item;
    });
    assert.equal((await catalog.read()).state.seq, before, 'nothing was written');
  });

  test(`two writers on two clients racing ${races} commits: every one applied, once, in one chain`, T, async () => {
    const { store, second } = fresh();
    const scope = freshScope();
    const writers = [catalogOf(store, scope), catalogOf(second, scope)];
    const busy = { count: 0 };
    const run = async (catalog, w) => {
      const answers = [];
      for (let n = 0; n < races / 2; n += 1) {
        answers.push(await commitUntilAnswered(catalog, request([createPicture(scope, `race/w${w}-${n}`, n)]), busy));
      }
      return answers;
    };
    const answers = (await Promise.all(writers.map(run))).flat();
    if (busy.count > 0) console.log(`racing: ${busy.count} busy answer(s), each sent again with its id`);
    assert.ok(answers.every((answer) => answer.result === 'applied'));
    assert.equal(new Set(answers.map((answer) => answer.seq)).size, races, 'one entry per commit');
    const { state, root } = await catalogOf(store, scope).read();
    assert.equal(Object.keys(state.items).length, races);
    assert.deepEqual([state.seq, root.tip.seq, root.generation], [races + 1, races + 1, races + 1]);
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
    test(`a lost reply ${when} the candidate landed: one entry, answered applied`, T, async () => {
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

  test('a void candidate is adopted: its caller is told void, and the next change applies', T, async () => {
    const { store } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    const stale = [addPicture(item, 7)];
    const id = newRequestId(requestTime(new Date()));
    await writeCandidate(store, scope, stale, { id });
    assert.deepEqual(await catalog.commit(request([addPicture(item, 1)])), { result: 'applied', seq: 4 });
    const told = await catalogOf(store, scope).commit({ ...request(stale), id });
    assert.deepEqual(told, { result: 'void', reason: 'item-changed', seq: 3 });
  });

  test('an applying candidate is adopted by the next writer, with the result its own writer computed', T, async () => {
    const { store, second } = fresh();
    const { scope, item } = await withPicture(store);
    const left = request([addPicture(item, 1, 9)], { by: 'acct_another000000000' });
    await writeCandidate(store, scope, left.changes, { id: left.id, by: left.by });
    const next = await catalogOf(second, scope).commit(request([createPicture(scope, 'signals/other', 3)]));
    assert.deepEqual(next, { result: 'applied', seq: 4 });
    const { state } = await catalogOf(store, scope).read();
    assert.equal(state.items[item].current, 2, 'the adopted candidate applied');
    assert.deepEqual(await catalogOf(store, scope).commit(left), { result: 'applied', seq: 3 });
  });

  test('a candidate over the writer limits is not adopted: evidence, and the scope is refused', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    const many = Array.from({ length: MAX_CHANGES + 1 }, () => ({
      op: 'item.edit',
      item,
      expect: { rev: 1 },
      set: { title: 'x' },
    }));
    await writeCandidate(store, scope, many);
    const writer = catalogOf(store, scope);
    await assert.rejects(writer.commit(request([addPicture(item, 1)])), (error) => {
      assert.equal(error.code, 'CATALOG_INTEGRITY');
      assert.match(String(error.details.found), /over the writer limits/);
      assert.equal(error.details.submitted, false);
      return true;
    });
    await assert.rejects(writer.read(), codeOf('CATALOG_INTEGRITY'), 'refused until restart');
    const reader = await catalogOf(store, scope).read();
    assert.equal(reader.state.seq, 2, 'a committed history is still read; the candidate is off the chain');
  });

  test('a candidate whose prev is not the tip is evidence, never adopted', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    await writeCandidate(store, scope, [addPicture(item, 1)], { edit: (e) => ({ ...e, prev: e.request.payload }) });
    await assert.rejects(catalogOf(store, scope).commit(request([addPicture(item, 1)])), codeOf('CATALOG_INTEGRITY'));
  });

  test('a bootstrap raced by three processes founds one journal; every request applies once', T, async () => {
    const { store, second } = fresh();
    const scope = freshScope();
    const writers = [catalogOf(store, scope), catalogOf(second, scope), catalogOf(store, scope)];
    const answers = await Promise.all(
      writers.map((catalog, n) => catalog.commit(request([createPicture(scope, `first/w${n}`, n)]))),
    );
    assert.deepEqual(answers.map((answer) => answer.seq).sort(), [2, 3, 4]);
    const root = await recordAt(store, EPOCH_KEY);
    const genesis = await recordAt(store, GENESIS_KEY);
    assert.equal(genesis.epoch, root.epoch, 'the journal genesis names');
    const { state } = await catalogOf(second, scope).read();
    assert.equal(Object.keys(state.items).length, 3);
  });

  test('status of a request in every class: uninitialized, unknown, pending, applied, void, reused', T, async () => {
    const { store, second } = fresh();
    const scope = freshScope();
    const status = (r) => catalogOf(second, scope).status(r.id, payloadOf(r.changes));
    const first = request([createPicture(scope, 'status/a')]);
    assert.deepEqual(await status(first), { status: 'uninitialized', bootstrap: 'none' });
    const catalog = catalogOf(store, scope);
    await catalog.commit(first);
    const item = first.changes[0].item;
    assert.equal((await status(first)).status, 'applied');
    const later = request([addPicture(item, 1)]);
    assert.equal((await status(later)).status, 'unknown');
    await writeCandidate(store, scope, later.changes, { id: later.id });
    const pending = await status(later);
    assert.deepEqual([pending.status, pending.seq], ['pending', 3]);
    assert.equal((await status(request([addPicture(item, 1)]))).status, 'unknown', 'another request at the successor');
    await catalog.commit(request([createPicture(scope, 'status/b')]));
    assert.deepEqual(await catalog.commit(later), { result: 'applied', seq: 3 });
    const stale = request([addPicture(item, 1, 4)]);
    await assert.rejects(catalog.commit(stale), codeOf('CATALOG_ITEM_CHANGED'));
    await writeCandidate(store, scope, stale.changes, { id: stale.id });
    await catalog.commit(request([createPicture(scope, 'status/c')]));
    const voided = await status(stale);
    assert.deepEqual([voided.status, voided.reason], ['void', 'item-changed']);
    const reused = await catalogOf(second, scope).status(stale.id, payloadOf([addPicture(item, 9)]));
    assert.equal(reused.status, 'reused');
    assert.equal(reused.root.tip.seq, 6);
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

  test('a reader with no process state rebuilds the same state from the store', T, async () => {
    const { store, second } = fresh();
    const { scope, catalog, item } = await withPicture(store);
    await catalog.commit(request([addPicture(item, 1)]));
    const rebuilt = await catalogOf(second, scope).read();
    assert.equal(digestRecord(rebuilt.state), digestRecord((await catalog.read()).state));
  });

  test(
    'validators of the root: each committed root has its own; a root written back matches no stale one',
    T,
    async () => {
      const { store } = fresh();
      const { catalog, item } = await withPicture(store);
      const first = await store.get(EPOCH_KEY);
      await catalog.commit(request([addPicture(item, 1)]));
      const second = await store.get(EPOCH_KEY);
      assert.notEqual(second.token, first.token, 'two roots of one journal, two validators');
      assert.ok(!second.body.equals(first.body));
      const rolledBack = await swap(store, EPOCH_KEY, first.body, second.token);
      assert.notEqual(rolledBack, second.token, 'the earlier root written back has another validator than the later');
      assert.equal(
        (await store.putIfMatch(EPOCH_KEY, second.body, second.token)).status,
        'precondition_failed',
        'the later root no longer matches',
      );
      const again = await store.get(EPOCH_KEY);
      assert.ok(again.body.equals(first.body));
      assert.equal(again.token, rolledBack, 'a read gives the bytes and the validator of one version');
    },
  );
}
