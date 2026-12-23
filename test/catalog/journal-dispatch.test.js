// The outcome dispatcher of a commit (docs/contracts/media-catalog.md §3.4), one case per row: the candidate put, the
// root write, the reads, the bootstrap writes, and the final reconciliation; each with the answer and `submitted` the
// row gives. Faults come from fault-store.js; budgets are short (scenario.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { gate } from './fault-store.js';
import { createPicture, request } from './journal-helpers.js';
import { ENTRY, GENESIS, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

describe('candidate put', () => {
  test('created: committed and answered', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('exists with our own bytes after a lost reply: adopted as ours', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-after' });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('ambiguous, the key missing: the identical bytes are sent again', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-before', times: 2 });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    const sends = scene.calls(outcome.name).filter((call) => call.op === 'putCreateOnly');
    assert.equal(sends.length, 3);
    assert.ok(
      sends.every((call) => call.bytes.equals(sends[0].bytes)),
      'identical bytes',
    );
  });

  test('ambiguous, the read of the key unknown: the read is sent again', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault(
      { op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-after' },
      { op: 'get', key: entryAt(3), fault: 'unavailable', times: 2 },
    );
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('unavailable: the round starts again, and commits', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'unavailable', times: 2 });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('unsupported: refused with STORE_UNSUPPORTED, submitted maybe, the scope latched', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'unsupported-after' });
    const process = scene.process();
    assertError(await scene.commit(process, scene.version(1)), 'STORE_UNSUPPORTED', 'maybe');
    await assert.rejects(process.read(), (error) => error.code === 'STORE_UNSUPPORTED');
  });

  test('integrity: refused with CATALOG_INTEGRITY, the scope latched', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'integrity' });
    const process = scene.process();
    assertError(await scene.commit(process, scene.version(1)), 'CATALOG_INTEGRITY', 'maybe');
    assertError(await scene.commit(process, scene.version(1)), 'CATALOG_INTEGRITY', false);
  });

  test('exists, then the key read missing: evidence', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault(
      { op: 'putCreateOnly', key: entryAt(3), fault: 'answer', result: { status: 'exists' } },
      { op: 'get', key: entryAt(3), fault: 'answer', result: { status: 'missing' } },
    );
    assertError(await scene.commit(scene.process(), scene.version(1)), 'CATALOG_INTEGRITY', false);
  });
});

describe('root write', () => {
  test('precondition failed after another writer adopted our candidate: answered from the record', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const held = gate();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'gate', gate: held.promise });
    const ours = scene.commit(scene.process(), scene.version(1));
    while (!scene.rules[0].taken) await new Promise((resolve) => setTimeout(resolve, 2));
    const other = await scene.commit(scene.process(), request([createPicture(scene.scope, 'scene/b')]));
    assert.deepEqual(other.answer, { result: 'applied', seq: 4 }, 'the other writer adopted ours at 3');
    held.open();
    assert.deepEqual((await ours).answer, { result: 'applied', seq: 3 });
  });

  test('missing under a conditional write: evidence', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'answer', result: { status: 'missing' } });
    assertError(await scene.commit(scene.process(), scene.version(1)), 'CATALOG_INTEGRITY', 'maybe');
  });

  test('ambiguous, the root read is ours: committed', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'ambiguous-after' });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    const writes = scene.calls(outcome.name).filter((call) => call.op === 'putIfMatch');
    assert.equal(writes.length, 1, 'no second write');
  });

  test('ambiguous, the root unchanged: the same write is sent again', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before', times: 2 });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    const writes = scene.calls(outcome.name).filter((call) => call.op === 'putIfMatch');
    assert.equal(writes.length, 3);
  });

  test('ambiguous, the root read unknown: the read is sent again', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const process = scene.process();
    await process.read();
    scene.fault(
      { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-after' },
      { op: 'get', key: (key) => ROOT.test(key) && scene.rules[0].taken === 1, fault: 'unavailable', times: 2 },
    );
    const outcome = await scene.commit(process, scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('unavailable: the round starts again; the candidate is ours, and commits', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'unavailable' });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  });

  test('unsupported: STORE_UNSUPPORTED, submitted maybe', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'unsupported-after' });
    assertError(await scene.commit(scene.process(), scene.version(1)), 'STORE_UNSUPPORTED', 'maybe');
  });

  test('integrity: CATALOG_INTEGRITY', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'integrity' });
    assertError(await scene.commit(scene.process(), scene.version(1)), 'CATALOG_INTEGRITY', 'maybe');
  });
});

describe('reads of a commit', () => {
  test('unknown: sent again within the bound, then the round starts again', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const process = scene.process();
    await process.read();
    scene.fault({ op: 'get', key: ROOT, fault: 'unavailable', times: 5 });
    const outcome = await scene.commit(process, scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    const gets = scene.calls(outcome.name).filter((call) => call.op === 'get' && ROOT.test(call.key));
    assert.equal(gets.length, 6, 'four tries in the first round, two in the next');
  });

  test('unsupported: STORE_UNSUPPORTED, submitted false', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const process = scene.process();
    await process.read();
    scene.fault({ op: 'get', key: ROOT, fault: 'unsupported-after' });
    assertError(await scene.commit(process, scene.version(1)), 'STORE_UNSUPPORTED', false);
  });

  test('a damaged entry the chain names: evidence', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'get', key: entryAt(2), fault: 'damaged', body: '{"x":1}' });
    assertError(await scene.commit(scene.process(), scene.version(1)), 'CATALOG_INTEGRITY', false);
  });
});

describe('bootstrap writes', () => {
  test('each bootstrap create with a lost reply after it landed: founded once', T, async () => {
    for (const key of [entryAt(1), GENESIS, ROOT]) {
      const scene = new Scenario();
      scene.fault({ op: 'putCreateOnly', key, fault: 'ambiguous-after' });
      const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
      assert.deepEqual(outcome.answer, { result: 'applied', seq: 2 }, String(key));
    }
  });

  test('each bootstrap create unavailable, or lost before it landed: sent again', T, async () => {
    for (const fault of ['unavailable', 'ambiguous-before']) {
      for (const key of [entryAt(1), GENESIS, ROOT]) {
        const scene = new Scenario();
        scene.fault({ op: 'putCreateOnly', key, fault, times: 2 });
        const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
        assert.deepEqual(outcome.answer, { result: 'applied', seq: 2 }, `${fault} ${key}`);
      }
    }
  });

  test('an opening whose key holds other bytes: evidence (its epoch is new)', T, async () => {
    const scene = new Scenario();
    scene.fault({
      op: 'putCreateOnly',
      key: entryAt(1),
      onCall: (call) => scene.put(call.key, '{"other":true}'),
    });
    const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
    assertError(outcome, 'CATALOG_INTEGRITY', false);
    assert.equal(await scene.genesis(), null, 'no genesis');
  });

  test('a bootstrap create that breaks the store, or finds damage: latched, submitted false', T, async () => {
    for (const [fault, code] of [
      ['unsupported-after', 'STORE_UNSUPPORTED'],
      ['integrity', 'CATALOG_INTEGRITY'],
    ]) {
      const scene = new Scenario();
      scene.fault({ op: 'putCreateOnly', key: GENESIS, fault });
      assertError(await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')])), code, false);
    }
  });

  test('a founding root that another writer wrote with other bytes is read and followed', T, async () => {
    const scene = new Scenario();
    const competitor = scene.clean();
    scene.fault({
      op: 'putCreateOnly',
      key: ROOT,
      onCall: async () => {
        await competitor.commit(request([createPicture(scene.scope, 'first/other')]));
      },
    });
    const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
    assert.equal(outcome.answer?.result, 'applied');
    assert.equal((await scene.root()).tip.seq, 3);
  });
});

describe('final reconciliation', () => {
  /** The root write of the commit never answers: it is abandoned at the ordinary deadline, and reconciled. */
  const hungRootWrite = (landAfterMs) => ({ op: 'putIfMatch', key: ROOT, fault: 'hang', landAfterMs });
  const afterHang = (scene) => (key) => ROOT.test(key) && scene.rules[0].taken === 1;

  test('a record found: the committed answer, from a root write that landed late', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault(hungRootWrite(50));
    const started = Date.now();
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    assert.ok(Date.now() - started >= 800, 'answered by the reconciliation after the ordinary deadline');
  });

  test('our candidate pending at tip + 1: CATALOG_BUSY, submitted maybe, pending', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault(hungRootWrite());
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assertError(outcome, 'CATALOG_BUSY', 'maybe');
    assert.equal(outcome.error.details.pending, 3);
  });

  test('no record and no unresolved attempt: CATALOG_BUSY, submitted false', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault({ op: 'putCreateOnly', key: ENTRY, fault: 'unavailable', times: Infinity });
    assertError(await scene.commit(scene.process(), scene.version(1)), 'CATALOG_BUSY', false);
  });

  test('a read unknown during reconciliation: CATALOG_BUSY with the current submitted', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    scene.fault(hungRootWrite());
    scene.fault({ op: 'get', key: afterHang(scene), fault: 'unavailable', times: Infinity });
    const outcome = await scene.commit(scene.process(), scene.version(1));
    assertError(outcome, 'CATALOG_BUSY', 'maybe');
    assert.equal(outcome.error.details.pending, undefined);
  });

  test('the root unsupported, or of another epoch, when reconciled', T, async () => {
    for (const [change, code] of [
      [{ state: 'future', admin: {} }, 'CATALOG_ROOT_UNSUPPORTED'],
      [{ epoch: 'ep_7h1k4m8q2t6v9x3z5b0d' }, 'CATALOG_ROOT_CHANGED'],
    ]) {
      const scene = new Scenario();
      await scene.withPicture();
      const body = Buffer.from(JSON.stringify({ ...(await scene.root()), ...change }));
      scene.fault(hungRootWrite());
      const result = { status: 'ok', body, token: '"other"' };
      scene.fault({ op: 'get', key: afterHang(scene), fault: 'answer', result, times: Infinity });
      assertError(await scene.commit(scene.process(), scene.version(1)), code, 'maybe');
    }
  });

  test('no root at all: CATALOG_BUSY, submitted false', T, async () => {
    const scene = new Scenario();
    scene.fault({ op: 'putCreateOnly', key: GENESIS, fault: 'unavailable', times: Infinity });
    assertError(await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')])), 'CATALOG_BUSY', false);
  });

  test('another payload committed first under our id, found by reconciliation: CATALOG_REQUEST_REUSED', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const mine = scene.version(1, 7);
    const twin = { ...mine, changes: [createPicture(scene.scope, 'scene/twin')] };
    scene.fault({
      op: 'putCreateOnly',
      key: entryAt(3),
      fault: 'hang',
      onCall: async () => assert.equal((await scene.clean().commit(twin)).seq, 3),
    });
    const outcome = await scene.commit(scene.process(), mine);
    assertError(outcome, 'CATALOG_REQUEST_REUSED');
  });
});
