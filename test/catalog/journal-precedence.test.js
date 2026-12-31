// What a commit answers when it has seen more than the store answers later (docs/contracts/media-catalog.md §3.4):
// a first record found by readiness is the answer; a committed reuse comes only from a committed chain; a root
// observation that halts is never replaced by a later read; other root bytes under the accepted validator are
// STORE_UNSUPPORTED on every path; a root is judged before a write is sent again; a read of
// other bytes resolves a create attempt; reconciliation reads a store without a root by its table; and admission
// failures say that nothing was written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import {
  EPOCH_KEY,
  entryKey,
  newRequestId,
  payloadOf,
  requestTime,
  timeOfRequestId,
} from '../../dist/catalog/index.js';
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
    const at = timeOfRequestId(id); // not the clock again: a second may have passed since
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
      // Other bytes under the validator the write was sent over: the broken store comes before the unsupported root.
      assertError(outcome, 'STORE_UNSUPPORTED', 'maybe');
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
      // A structurally valid successor (one more entry, one more generation) that carries its predecessor's validator.
      const tip = { seq: root.tip.seq + 1, entry: `sha256:${'c'.repeat(64)}` };
      const body = Buffer.from(canonicalBytes({ ...root, generation: root.generation + 1, tip }));
      scene.fault(
        { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before' },
        { op: 'get', key: ROOT, fault: 'answer', result: { status: 'ok', body, token }, times: 1 },
      );
      scene.rules[1].key = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
      const outcome = await scene.commit(process, scene.version(1));
      assertError(outcome, 'STORE_UNSUPPORTED', 'maybe');
      await assert.rejects(process.read(), (error) => error.code === 'STORE_UNSUPPORTED', 'latched');
    },
  );

  test(
    'after a root write without an answer, its own proposed root under the old validator: not taken',
    T,
    async () => {
      const scene = new Scenario();
      await scene.withPicture();
      const process = scene.process();
      await process.read();
      const { token } = await scene.base.get(EPOCH_KEY);
      const served = { op: 'get', key: ROOT, fault: 'answer', result: null, times: 1 };
      const write = {
        op: 'putIfMatch',
        key: ROOT,
        fault: 'ambiguous-after',
        onCall: (call) => (served.result = { status: 'ok', body: Buffer.from(call.bytes), token }),
      };
      served.key = (key) => ROOT.test(key) && write.taken === 1;
      scene.fault(write, served);
      const outcome = await scene.commit(process, scene.version(1));
      assertError(outcome, 'STORE_UNSUPPORTED', 'maybe');
      await assert.rejects(process.read(), (error) => error.code === 'STORE_UNSUPPORTED', 'latched');
    },
  );
});

describe('one rule of validators on every path: other root bytes under the accepted validator', () => {
  /** The bodies served: a root of a later schema (unsupported), and bytes that are no root (damage). */
  const BODIES = {
    'an unsupported root': (root) => Buffer.from(canonicalBytes({ ...root, schema: 'catalog-epoch/3' })),
    'damaged bytes': () => Buffer.from('{"x":1}'),
  };

  /** What a read or a status answered, as a commit outcome is: the answer or the error. */
  const outcomeOf = (promise) =>
    promise.then(
      (answer) => ({ answer }),
      (error) => ({ error }),
    );

  /** Each path: the call, and when its root get is the one that is served the other bytes. */
  const PATHS = {
    read: { call: (scene, process) => outcomeOf(process.read()) },
    status: { call: (scene, process) => outcomeOf(scene.status(process, scene.version(1))) },
    commit: { call: (scene, process) => scene.commit(process, scene.version(1)) },
    reconciliation: {
      // The round's root write loses: at the lost-round bound the reconciliation reads the root.
      prepare: (scene) => [{ op: 'putIfMatch', key: ROOT, fault: 'answer', result: { status: 'precondition_failed' } }],
      after: (rules) => rules[0].taken === 1,
      budgets: { lostRounds: 1 },
      call: (scene, process) => scene.commit(process, scene.version(1)),
    },
  };

  for (const [path, how] of Object.entries(PATHS)) {
    for (const [name, bodyOf] of Object.entries(BODIES)) {
      test(`${path}: ${name} under the accepted validator is STORE_UNSUPPORTED, latched`, T, async () => {
        const scene = new Scenario();
        await scene.withPicture();
        const process = scene.process({ ...QUICK, ...how.budgets });
        await process.read();
        const { token } = await scene.base.get(EPOCH_KEY);
        const result = { status: 'ok', body: bodyOf(await scene.root()), token };
        const before = how.prepare?.(scene) ?? [];
        const key = (value) => ROOT.test(value) && (how.after?.(before) ?? true);
        const served = { op: 'get', fault: 'answer', result, key };
        scene.fault(...before, served);
        const outcome = await how.call(scene, process);
        assertError(outcome, 'STORE_UNSUPPORTED');
        assert.equal(served.taken, 1, 'the root get was served the other bytes');
        await assert.rejects(process.read(), (error) => error.code === 'STORE_UNSUPPORTED', 'latched');
      });
    }
  }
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
  /** The founding write hangs for a second; the reads after it have the usual reserve, also on a busy computer. */
  const PATIENT = { ...QUICK, commitMs: 4_000, reserveMs: 3_000 };

  /** A bootstrap that runs out of time at its founding root, with what the store then holds. */
  async function outOfTime(scene, afterHang) {
    scene.fault({ op: 'putCreateOnly', key: ROOT, fault: 'hang', onCall: afterHang });
    return scene.commit(scene.process(PATIENT), request([createPicture(scene.scope, 'first/a')]));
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
    const outcome = await scene.commit(scene.process(PATIENT), mine);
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

describe('answers established before a failure', () => {
  test('a catch-up stopped by its deadline after it applied our committed candidate: applied', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    // Armed by the read of the last suffix entry: the first look at the clock after it (before the first entry is
    // applied) is in time, every later one an hour late, so the deadline comes after 1,024 applied entries.
    let armed = false;
    let looks = 0;
    const late = () => armed && ++looks > 1;
    const clock = { now: () => performance.now() + (late() ? 3_600_000 : 0) };
    const process = scene.process({ ...QUICK, commitMs: 30_000, reserveMs: 3_000 }, { clock });
    await process.read();
    const other = scene.clean();
    const last = 3 + 1_025;
    scene.fault(
      {
        op: 'putIfMatch',
        key: ROOT,
        fault: 'ambiguous-before',
        invocation: 'A',
        onCall: async () => {
          for (let n = 0; n < 1_025; n += 1) await other.commit(request([createPicture(scene.scope, `bulk/${n}`, n)]));
        },
      },
      { op: 'get', key: entryAt(last), invocation: 'A', onCall: () => (armed = true) },
    );
    const outcome = await scene.commit(process, scene.version(1), 'A');
    assert.ok(armed, 'the deadline came while the suffix was applied');
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  /** A bootstrap that loses the founding root to a writer that founds it and commits what `then` commits. */
  async function racedBootstrap(scene, mine, then) {
    let reads = 0;
    scene.fault(
      { op: 'putCreateOnly', key: ROOT, invocation: 'A', onCall: () => then(scene.clean()) },
      {
        op: 'get',
        key: (key) => ROOT.test(key) && ++reads > 3,
        fault: 'unavailable',
        times: Infinity,
        invocation: 'A',
      },
    );
    return scene.commit(scene.process(), mine, 'A');
  }

  test('a bootstrap that follows another writer to our applied record answers it', T, async () => {
    const scene = new Scenario();
    const mine = request([createPicture(scene.scope, 'first/a')]);
    const outcome = await racedBootstrap(scene, mine, (other) => other.commit(mine));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 2 });
  });

  test('a bootstrap that follows another writer to our void record answers it', T, async () => {
    const scene = new Scenario();
    const mine = request([createPicture(scene.scope, 'first/taken')]);
    const outcome = await racedBootstrap(scene, mine, async (other) => {
      await other.commit(request([createPicture(scene.scope, 'first/taken')]));
      await writeCandidate(scene.base, scene.scope, mine.changes, { id: mine.id });
      await other.commit(request([createPicture(scene.scope, 'first/c')]));
    });
    assert.deepEqual(outcome.answer, { result: 'void', reason: 'name-taken', seq: 3 });
  });

  test('a bootstrap that follows another writer to a reuse of our id answers the reuse', T, async () => {
    const scene = new Scenario();
    const mine = request([createPicture(scene.scope, 'first/a')]);
    const twin = { ...mine, changes: [createPicture(scene.scope, 'first/twin')] };
    const outcome = await racedBootstrap(scene, mine, (other) => other.commit(twin));
    assertError(outcome, 'CATALOG_REQUEST_REUSED');
  });
});
