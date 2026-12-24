// What a commit answers when it has seen more than the store answers later (docs/contracts/media-catalog.md §3.4):
// a first record found by readiness is the answer; a committed reuse comes only from a committed chain; a root
// observation that halts is never replaced by a later read; a root is judged before a write is sent again; a read of
// other bytes resolves a create attempt; reconciliation reads a store without a root by its table; and admission
// failures say that nothing was written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, entryKey, newRequestId, payloadOf, requestTime } from '../../dist/catalog/index.js';
import { ENTRIES, genesisOf } from './helpers.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { GENESIS, QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

/** Every root read of invocation `name` unavailable once its first was answered: it cannot read the root again. */
function rootReadsFailAfterFirst(scene, name) {
  let reads = 0;
  const key = (value) => ROOT.test(value) && ++reads > 1;
  scene.fault({ op: 'get', key, fault: 'unavailable', times: Infinity, invocation: name });
}

describe('a first record found by readiness', () => {
  test('applied, void and reused answers come before any other read', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const applied = scene.version(1);
    const voided = scene.version(1, 5);
    assert.equal((await scene.clean().commit(applied)).result, 'applied');
    await writeCandidate(scene.base, scene.scope, voided.changes, { id: voided.id });
    await scene.clean().commit(request([createPicture(scene.scope, 'scene/next')]));
    const reused = { ...applied, changes: [createPicture(scene.scope, 'scene/twin')] };
    const retry = async (value, name) => {
      rootReadsFailAfterFirst(scene, name);
      return scene.commit(scene.process(), value, name);
    };
    assert.deepEqual((await retry(applied, 'applied')).answer, { result: 'applied', seq: 3 });
    const voidAnswer = (await retry(voided, 'void')).answer;
    assert.deepEqual(voidAnswer, { result: 'void', reason: 'item-changed', seq: 4 });
    assertError(await retry(reused, 'reused'), 'CATALOG_REQUEST_REUSED');
  });
});

describe('a reuse is a committed fact', () => {
  /** A store whose bootstrap stopped after genesis, its opening of request `id`. */
  async function stopped(scene, id) {
    const at = requestTime(new Date());
    const changes = [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }];
    const opening = {
      ...ENTRIES[0],
      scope: scene.scope,
      request: { id, at, by: 'acct_0123456789abcdef', payload: payloadOf(changes) },
      changes,
    };
    await scene.put(entryKey(opening.epoch, 1), opening);
    await scene.put('catalog/v1/genesis.json', genesisOf(opening));
  }

  test('an id of an opening not yet committed: the root is founded, then the reuse is answered', T, async () => {
    const scene = new Scenario();
    const id = newRequestId(requestTime(new Date()));
    await stopped(scene, id);
    const mine = request([createPicture(scene.scope, 'reuse/a')], { id });
    const outcome = await scene.commit(scene.process(), mine);
    assertError(outcome, 'CATALOG_REQUEST_REUSED');
    assert.ok(await scene.root(), 'the founding root exists: the reuse is of a committed record');
    assert.equal((await scene.status(scene.process(), mine)).status.status, 'reused');
  });

  test('an id of the opening of a competing bootstrap that won genesis: the same', T, async () => {
    const scene = new Scenario();
    const id = newRequestId(requestTime(new Date()));
    scene.fault({ op: 'putCreateOnly', key: GENESIS, onCall: () => stopped(scene, id) });
    const mine = request([createPicture(scene.scope, 'reuse/b')], { id });
    assertError(await scene.commit(scene.process(), mine), 'CATALOG_REQUEST_REUSED');
    assert.ok(await scene.root());
  });
});

describe('root observations that halt', () => {
  const futureRoot = (root) => Buffer.from(canonicalBytes({ ...root, schema: 'catalog-epoch/3' }));

  test('other bytes at the founding root: an unsupported root keeps its answer', T, async () => {
    const scene = new Scenario();
    const body = futureRoot({ schema: 'catalog-epoch/3', scope: scene.scope });
    scene.fault(
      { op: 'putCreateOnly', key: ROOT, fault: 'ambiguous-before' },
      { op: 'get', key: ROOT, fault: 'answer', result: { status: 'ok', body, token: '"other"' }, times: 1 },
    );
    scene.rules[1].key = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
    const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
    assertError(outcome, 'CATALOG_ROOT_UNSUPPORTED', false);
  });

  test('other bytes at the founding root: damage keeps its answer', T, async () => {
    const scene = new Scenario();
    scene.fault(
      { op: 'putCreateOnly', key: ROOT, fault: 'ambiguous-before' },
      { op: 'get', key: ROOT, fault: 'damaged', body: '{"schema":"catalog-epoch/2"}' },
    );
    scene.rules[1].key = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
    assertError(await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')])), 'CATALOG_INTEGRITY');
  });

  test(
    'after a root write without an answer, an unsupported root with the old token is not written over',
    T,
    async () => {
      const scene = new Scenario();
      await scene.withPicture();
      const process = scene.process();
      await process.read();
      const { token } = await scene.base.get(EPOCH_KEY);
      const body = futureRoot(await scene.root());
      scene.fault(
        { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before' },
        { op: 'get', key: ROOT, fault: 'answer', result: { status: 'ok', body, token }, times: 1 },
      );
      scene.rules[1].key = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
      const outcome = await scene.commit(process, scene.version(1));
      assertError(outcome, 'CATALOG_ROOT_UNSUPPORTED', 'maybe');
      assert.equal(scene.calls(outcome.name).filter((call) => call.op === 'putIfMatch').length, 1, 'never sent again');
    },
  );

  test(
    'after a root write without an answer, the old token with other bytes: the store broke its validators',
    T,
    async () => {
      const scene = new Scenario();
      await scene.withPicture();
      const process = scene.process();
      await process.read();
      const root = await scene.root();
      const { token } = await scene.base.get(EPOCH_KEY);
      const body = Buffer.from(canonicalBytes({ ...root, generation: root.generation + 1, tip: { ...root.tip } }));
      scene.fault(
        { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before' },
        { op: 'get', key: ROOT, fault: 'answer', result: { status: 'ok', body, token }, times: 1 },
      );
      scene.rules[1].key = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
      const outcome = await scene.commit(process, scene.version(1));
      assert.ok(['STORE_UNSUPPORTED', 'CATALOG_INTEGRITY'].includes(outcome.error?.code), outcome.error?.code);
    },
  );
});

describe('attempts resolved by what a catch-up reads', () => {
  test(
    'a catch-up that reads other bytes at our candidate key: submitted false, though it cannot finish',
    T,
    async () => {
      const scene = new Scenario();
      await scene.withPicture();
      const process = scene.process();
      await process.read();
      const other = scene.clean();
      scene.fault(
        {
          op: 'putCreateOnly',
          key: entryAt(3),
          fault: 'ambiguous-before',
          invocation: 'A',
          onCall: async () => {
            await other.commit(request([createPicture(scene.scope, 'scene/b3')]));
            await other.commit(request([createPicture(scene.scope, 'scene/b4')]));
          },
        },
        { op: 'get', key: entryAt(3), fault: 'unavailable', times: 4, invocation: 'A' },
        { op: 'get', key: entryAt(4), fault: 'unavailable', times: Infinity, invocation: 'A' },
      );
      assertError(await scene.commit(process, scene.version(1), 'A'), 'CATALOG_BUSY', false);
    },
  );
});

describe('reconciliation of a store without a root', () => {
  /** A bootstrap that runs out of time at its founding root, with what the store then holds. */
  async function outOfTime(scene, afterHang) {
    scene.fault({ op: 'putCreateOnly', key: ROOT, fault: 'hang', onCall: afterHang });
    return scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
  }

  test('entry 2 beside genesis and no root, found by reconciliation: evidence, latched', T, async () => {
    const scene = new Scenario();
    const outcome = await outOfTime(scene, async () => {
      const genesis = await scene.genesis();
      await scene.put(entryKey(genesis.epoch, 2), { ...ENTRIES[1], scope: scene.scope, epoch: genesis.epoch });
    });
    assertError(outcome, 'CATALOG_INTEGRITY', false);
  });

  test('damaged genesis found by reconciliation: evidence', T, async () => {
    const scene = new Scenario();
    scene.fault({ op: 'get', key: GENESIS, fault: 'damaged', body: '{"x":1}', times: Infinity });
    scene.rules[0].key = (key) => GENESIS.test(key) && (scene.rules[1]?.taken ?? 0) >= 1;
    const outcome = await outOfTime(scene, () => undefined);
    assertError(outcome, 'CATALOG_INTEGRITY', false);
  });

  test('a root founded by another writer meanwhile: followed to the committed answer', T, async () => {
    const scene = new Scenario();
    const mine = request([createPicture(scene.scope, 'first/a')]);
    scene.fault({
      op: 'putCreateOnly',
      key: ROOT,
      fault: 'hang',
      onCall: () => setTimeout(() => void scene.clean().commit(mine), 50),
    });
    const outcome = await scene.commit(scene.process(), mine);
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 2 });
  });
});

describe('admission failures', () => {
  test('each says submitted false, touches no store and latches nothing', T, async () => {
    const scene = new Scenario();
    const process = scene.process(QUICK);
    const at = (ms) => requestTime(new Date(Date.now() + ms));
    const edit = (title) => ({ op: 'item.edit', item: 'as_0f6d4n9b5c1x7q2m8k3v', expect: { rev: 1 }, set: { title } });
    const cases = [
      [{ ...request([edit('a')]), changes: [] }, 'CATALOG_REQUEST_INVALID'],
      [request(Array.from({ length: 2_001 }, (_, n) => edit(`t${n}`))), 'CATALOG_TOO_MANY_CHANGES'],
      [request([edit('a')], { at: at(-25 * 3600_000) }), 'CATALOG_REQUEST_EXPIRED'],
      [request([edit('a')], { at: at(10 * 60_000) }), 'CATALOG_REQUEST_AHEAD'],
      [request([edit('x'.repeat(1_048_576))]), 'CATALOG_REQUEST_TOO_LARGE'],
    ];
    for (const [value, code] of cases) {
      await assert.rejects(process.commit(value), (error) => {
        assert.equal(error.code, code);
        assert.equal(error.details.submitted, false, code);
        return true;
      });
    }
    assert.deepEqual(scene.calls(), [], 'no store call');
    assert.equal((await process.read()).root, null, 'no latch: the catalog still reads');
  });
});
