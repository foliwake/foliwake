// Deterministic schedules of the catalog journal (docs/contracts/media-catalog.md §3.4, §5): two processes or one
// process and a store interleaved at chosen points, each with the answer the contract gives. Gates hold a call until
// the other side has done its part; nothing here waits on chance.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { entryKey, payloadOf } from '../../dist/catalog/index.js';
import { ScopeState } from '../../dist/catalog/journal/scope.js';
import { gate } from './fault-store.js';
import { ENTRIES, genesisOf, openingAfter, rootFor, nextEntry } from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { checkHealthyRun } from './oracle.js';
import { GENESIS, QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition) => {
  while (!condition()) await wait(2);
};

/** The logical request of a request: its id and payload. */
const logicalOf = (value) => ({ id: value.id, payload: payloadOf(value.changes) });

/** Commits `count` pictures past the faults. */
async function commitPictures(scene, count, prefix = 'more') {
  const clean = scene.clean();
  for (let n = 0; n < count; n += 1) await clean.commit(request([createPicture(scene.scope, `${prefix}/${n}`, n)]));
}

test('a cold replay pauses after its root read; another commits T+1 and leaves T+2: no alarm', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const held = gate();
  scene.fault({ op: 'get', key: entryAt(2), fault: 'gate', gate: held.promise });
  const reading = scene.process().read();
  await until(() => scene.rules[0].taken);
  await scene.clean().commit(scene.version(1));
  await writeCandidate(scene.base, scene.scope, [createPicture(scene.scope, 'scene/late')]);
  held.open();
  const read = await reading;
  assert.equal(read.state.seq, 2, 'the state at the root it read');
  assert.equal(read.root.tip.seq, 2);
});

test(
  'a bootstrap pauses after its second missing-root read; another founds the root and writes entry 2',
  T,
  async () => {
    const scene = new Scenario();
    const founder = scene.clean();
    const held = gate();
    scene.fault({ op: 'get', key: entryAt(1), fault: 'gate', gate: held.promise });
    const committing = scene.commit(scene.process(), request([createPicture(scene.scope, 'first/a')]));
    await until(() => scene.rules[0].taken);
    await founder.commit(request([createPicture(scene.scope, 'first/b')]));
    held.open();
    const outcome = await committing;
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 }, 'no root-loss alarm: the root was read again');
  },
);

test('a catch-up fails halfway; the same root again: the missing suffix is applied from the state', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const reader = scene.process();
  await reader.read();
  await commitPictures(scene, 2);
  scene.fault({ op: 'get', key: entryAt(4), fault: 'unavailable' });
  await assert.rejects(reader.read(), (error) => error.code === 'STORE_UNAVAILABLE');
  const read = await reader.read();
  assert.equal(read.state.seq, 4);
  const gets = scene.calls().filter((call) => call.op === 'get' && entryAt(3).test(call.key));
  assert.equal(gets.length, 2, 'entry 3 was read in each catch-up, and applied once');
});

test('a catch-up fails halfway; an advanced root: no entry skipped', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const reader = scene.process();
  await reader.read();
  await commitPictures(scene, 2);
  scene.fault({ op: 'get', key: entryAt(4), fault: 'unavailable' });
  await assert.rejects(reader.read(), (error) => error.code === 'STORE_UNAVAILABLE');
  await commitPictures(scene, 1, 'later');
  const read = await reader.read();
  const fresh = await scene.clean().read();
  assert.deepEqual(read.state, fresh.state);
});

/** A process state whose next application of an entry fails, as a bug would make it. */
class FailingOnce extends ScopeState {
  failApply = false;
  failInstall = false;
  apply(entry, digest) {
    if (!this.failApply) return super.apply(entry, digest);
    this.failApply = false;
    this.replayed = null;
    throw new Error('test: the application failed');
  }
  install(replay, applied) {
    if (!this.failInstall) return super.install(replay, applied);
    this.failInstall = false;
    throw new Error('test: the application failed');
  }
}

test('the root write is ok, then the local application fails: the next round answers once', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const state = new FailingOnce();
  const process = scene.process(QUICK, { state });
  await process.read();
  scene.fault({ op: 'putIfMatch', key: ROOT, afterApply: () => (state.failApply = true) });
  const outcome = await scene.commit(process, scene.version(1));
  assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  assert.equal((await scene.root()).tip.seq, 3, 'one entry');
});

/** The root bytes after each of `count` more commits. */
async function rootsOf(scene, count) {
  const roots = [];
  for (let n = 0; n < count; n += 1) {
    await commitPictures(scene, 1, `gen${n}`);
    roots.push((await scene.base.get('catalog/v1/epoch.json')).body);
  }
  return roots;
}

const servedRoot = (body) => ({
  op: 'get',
  key: ROOT,
  fault: 'answer',
  result: { status: 'ok', body, token: '"old"' },
});

test(
  'a cold walk authenticates a generation-20 root, its application fails, then generation 19: evidence',
  T,
  async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const roots = await rootsOf(scene, 18);
    assert.equal(JSON.parse(roots.at(-1)).generation, 20);
    const state = new FailingOnce();
    state.failInstall = true;
    const process = scene.process(QUICK, { state });
    await assert.rejects(process.read(), /the application failed/);
    scene.fault(servedRoot(roots.at(-2)));
    await assert.rejects(process.read(), (error) => error.code === 'CATALOG_INTEGRITY');
  },
);

test('a cold walk fails before it authenticates generation 20, then generation 19: accepted cold', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const roots = await rootsOf(scene, 18);
  const process = scene.process();
  scene.fault({ op: 'get', key: entryAt(20), fault: 'unavailable' });
  await assert.rejects(process.read(), (error) => error.code === 'STORE_UNAVAILABLE');
  scene.fault(servedRoot(roots.at(-2)));
  assert.equal(
    (await process.read()).state.seq,
    19,
    'no lineage yet: the older root is read, as the store is trusted to keep its root',
  );
});

test('an ambiguous candidate put, then failing reads: submitted maybe through every later error', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = scene.process();
  await process.read();
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-before' },
    { op: 'get', key: () => scene.rules[0].taken === 1, fault: 'unavailable', times: Infinity },
  );
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', 'maybe');
});

test('a later round fails before it sends, after an earlier ambiguous one: submitted maybe', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = scene.process();
  await process.read();
  const sent = () => scene.rules[0].taken === 1;
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-before' },
    { op: 'get', key: (key) => entryAt(3).test(key) && sent(), fault: 'unavailable', times: 4 },
    { op: 'get', key: (key) => ROOT.test(key) && scene.rules[1].taken === 4, fault: 'unavailable', times: Infinity },
  );
  const outcome = await scene.commit(process, scene.version(1));
  assertError(outcome, 'CATALOG_BUSY', 'maybe');
  const sends = scene.calls(outcome.name).filter((call) => call.op === 'putCreateOnly');
  assert.equal(sends.length, 1, 'the later rounds sent nothing');
});

test('status unknown; then a delayed candidate lands and is adopted: status applied', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const mine = scene.version(1);
  // Each put hangs: when a timer is a moment early, there is time left to send the same one again.
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'hang', landAfterMs: 1_600, times: Infinity });
  const outcome = await scene.commit(scene.process(), mine);
  assertError(outcome, 'CATALOG_BUSY', 'maybe');
  assert.equal((await scene.status(scene.process(), mine)).status.status, 'unknown');
  await until(() => scene.calls().some((call) => call.op === 'putCreateOnly' && call.appliedAt !== null));
  assert.equal((await scene.status(scene.process(), mine)).status.status, 'pending');
  await scene.clean().commit(request([createPicture(scene.scope, 'scene/next')]));
  const later = (await scene.status(scene.process(), mine)).status;
  assert.deepEqual([later.status, later.seq], ['applied', 3]);
  checkHealthyRun(scene.store, scene.scope, [{ invocation: outcome.name, ...outcome, request: logicalOf(mine) }]);
});

test('a malformed object below an older epoch opening, in a speculative batch: no alarm', T, async () => {
  const toB = openingAfter(ENTRIES);
  const inB = nextEntry([...ENTRIES, toB.opening], {
    at: '2026-01-07T09:30:00Z',
    changes: [{ op: 'item.edit', item: ENTRIES[1].changes[0].item, expect: { rev: 4 }, set: { title: 'B' } }],
  });
  const toC = openingAfter([...ENTRIES, toB.opening, inB], {
    epoch: 'ep_7h1k4m8q2t6v9x3z5b0d',
    at: '2026-01-07T10:00:00Z',
  });
  const chain = [...ENTRIES, toB.opening, inB, toC.opening];
  const store = new Map(chain.map((entry) => [entryKey(entry.epoch, entry.seq), entry]));
  store.set('catalog/v1/epoch.json', rootFor(toC.opening));
  store.set('catalog/v1/genesis.json', genesisOf(ENTRIES[0]));
  store.set(entryKey(toB.opening.epoch, 5), { malformed: true });
  for (const { read, replay } of IMPLEMENTATIONS) {
    assert.deepEqual(await read(store, ENTRIES[0].scope), replay(ENTRIES[0].scope, chain));
  }
});

test('an empty store: a refused first request writes nothing, with and without an initializer', T, async () => {
  const scene = new Scenario();
  const unknown = request([
    { op: 'item.edit', item: 'as_0f6d4n9b5c1x7q2m8k3v', expect: { rev: 1 }, set: { title: 'x' } },
  ]);
  const alone = await scene.commit(scene.process(), unknown);
  assertError(alone, 'CATALOG_UNKNOWN_ITEM', false);
  assert.deepEqual(
    scene.calls(alone.name).filter((call) => call.op !== 'get'),
    [],
  );
  assert.equal(await scene.root(), null);
  const held = gate();
  scene.fault({ op: 'get', key: GENESIS, fault: 'gate', gate: held.promise });
  const racing = scene.commit(scene.process(), unknown);
  await until(() => scene.rules[0].taken);
  await scene.clean().commit(request([createPicture(scene.scope, 'first/a')]));
  held.open();
  const raced = await racing;
  assertError(raced, 'CATALOG_UNKNOWN_ITEM', false);
  assert.deepEqual(
    scene.calls(raced.name).filter((call) => call.op !== 'get'),
    [],
  );
});

test('a root in a reserved state: CATALOG_ROOT_UNSUPPORTED, no write, no alarm', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  await scene.replaceRoot({ ...(await scene.root()), state: 'stopped', admin: { reason: 'test' } });
  const outcome = await scene.commit(scene.process(), scene.version(1));
  assertError(outcome, 'CATALOG_ROOT_UNSUPPORTED', false);
  assert.deepEqual(
    scene.calls(outcome.name).filter((call) => call.op !== 'get'),
    [],
  );
});

test('the same id and payload from another principal, adopted: the answer before any other call', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const mine = scene.version(1);
  await writeCandidate(scene.base, scene.scope, mine.changes, { id: mine.id, by: 'acct_another000000000' });
  const process = scene.process();
  await process.read();
  const written = () => scene.calls().some((call) => call.op === 'putIfMatch');
  scene.fault({ op: 'get', key: (key) => ROOT.test(key) && written(), fault: 'unavailable', times: Infinity });
  const outcome = await scene.commit(process, mine);
  assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
  const calls = scene.calls(outcome.name);
  assert.equal(calls.at(-1).op, 'putIfMatch', 'looked up right after the root write');
});

test('an unrelated candidate adopted; an ambiguous root write; failing reads: submitted false', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  await writeCandidate(scene.base, scene.scope, [createPicture(scene.scope, 'scene/other')]);
  const process = scene.process();
  await process.read();
  scene.fault(
    { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before' },
    { op: 'get', key: () => scene.rules[0].taken === 1, fault: 'unavailable', times: Infinity },
  );
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', false);
});

test('one call fails before it sends; another commits the same request: false, then status applied', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const same = scene.version(1);
  scene.fault({ op: 'get', invocation: 'first', fault: 'unavailable', times: Infinity });
  assertError(await scene.commit(scene.process(), same, 'first'), 'STORE_UNAVAILABLE', false);
  assert.deepEqual((await scene.commit(scene.process(), same)).answer, { result: 'applied', seq: 3 });
  assert.equal((await scene.status(scene.process(), same)).status.status, 'applied');
});

test('an abandoned call whose delayed put lands after its caller was told maybe: status reports it', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const mine = scene.version(1);
  // Each put hangs, as above.
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), fault: 'hang', landAfterMs: 1_500, times: Infinity });
  const outcome = await scene.commit(scene.process(), mine);
  assertError(outcome, 'CATALOG_BUSY', 'maybe');
  await until(() => scene.calls().some((call) => call.appliedAt !== null && call.op === 'putCreateOnly'));
  assert.equal((await scene.status(scene.process(), mine)).status.status, 'pending');
  checkHealthyRun(scene.store, scene.scope, [{ ...outcome, invocation: outcome.name, request: logicalOf(mine) }]);
});

test('the root rolled back after a successful write, before the reply: answered as the write said', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const before = (await scene.base.get('catalog/v1/epoch.json')).body;
  scene.fault({ op: 'putIfMatch', key: ROOT, afterApply: () => scene.replaceRoot(before.toString('utf8')) });
  const outcome = await scene.commit(scene.process(), scene.version(1));
  assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 }, 'outside the healthy budget: no detection asked');
});

test('a candidate created between the root get of a status and its successor get: pending', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const mine = scene.version(1);
  const held = gate();
  scene.fault({ op: 'get', key: entryAt(3), fault: 'gate', gate: held.promise });
  const asking = scene.status(scene.process(), mine);
  await until(() => scene.rules[0].taken);
  await writeCandidate(scene.base, scene.scope, mine.changes, { id: mine.id });
  held.open();
  assert.equal((await asking).status.status, 'pending');
  const other = scene.version(1, 5);
  const before = await scene.status(scene.process(), other);
  assert.equal(before.status.status, 'unknown', 'created after its successor get, the other order');
});

test('a commit whose ordinary deadline passes while it waits in the queue never runs', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = scene.process();
  await process.read();
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), fault: 'hang' },
    { op: 'get', key: entryAt(3), fault: 'hang', times: Infinity },
  );
  const first = scene.commit(process, scene.version(1));
  await until(() => scene.rules[0].taken);
  await wait(100);
  const second = await scene.commit(process, scene.version(1, 3), 'queued');
  assertError(second, 'CATALOG_BUSY', false);
  assert.deepEqual(scene.calls('queued'), [], 'its work never ran');
  assertError(await first, 'CATALOG_BUSY', 'maybe');
});

test('a bootstrap stopped between genesis and the founding root: read, status, then a commit', T, async () => {
  const scene = new Scenario();
  scene.fault({ op: 'putCreateOnly', key: ROOT, fault: 'unavailable', times: Infinity });
  const stopped = request([createPicture(scene.scope, 'first/a')]);
  assertError(await scene.commit(scene.process(), stopped), 'CATALOG_BUSY', false);
  scene.rules.length = 0;
  assert.ok(await scene.genesis(), 'genesis was written');
  const read = await scene.process().read();
  assert.deepEqual([read.state.seq, read.root], [0, null]);
  const status = (await scene.status(scene.process(), stopped)).status;
  assert.deepEqual(status, { status: 'uninitialized', bootstrap: 'incomplete' });
  const resumed = await scene.commit(scene.process(), stopped);
  assert.deepEqual(resumed.answer, { result: 'applied', seq: 2 });
  assert.equal((await scene.genesis()).epoch, (await scene.root()).epoch, 'resumed from genesis');
});

test(
  'genesis written by a competitor naming an entry 1 that is no opening: evidence, no founding root',
  T,
  async () => {
    const scene = new Scenario();
    const notOpening = { ...ENTRIES[1], scope: scene.scope, seq: 1, prev: null, epoch: 'ep_7h1k4m8q2t6v9x3z5b0d' };
    await scene.put(entryKey(notOpening.epoch, 1), notOpening);
    await scene.put('catalog/v1/genesis.json', genesisOf(notOpening));
    const outcome = await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')]));
    assertError(outcome, 'CATALOG_INTEGRITY', false);
    assert.equal(await scene.root(), null);
  },
);
