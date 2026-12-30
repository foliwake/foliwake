// The history oracle on a machine that stands still at a bad moment (oracle.js, oracle-phases.js, oracle-proposals.js).
// The journal decides by the last look it took at its clock, so between that look and what follows any time may pass.
// Each schedule here stands still at one such point (fault-store.js, `standStill`: the clock moves on, nothing waits),
// gets an answer the contract allows, and must be accepted; and the same run changed to one a faulty engine could
// give, without what made it allowed, must be rejected.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { payloadOf } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { as } from './fault-store.js';
import { createPicture, request } from './journal-helpers.js';
import { checkHealthyRun } from './oracle.js';
import { QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
/** The time of ordinary work: standing still this long at any point of it brings its deadline. */
const ORDINARY_MS = QUICK.commitMs - QUICK.reserveMs;

const accepts = (run, outcomes, others) => checkHealthyRun(run, run.scope, outcomes, others);
const rejects = (run, outcomes, others, problem) =>
  assert.throws(() => checkHealthyRun(run, run.scope, outcomes, others), problem);

/** What the oracle reads of a scene: its log, works and looks, with `changes` in place of some of them. */
const runOf = (scene, changes = {}) => ({ ...scene.store, scope: scene.scope, ...changes });

/** A logged journal with one picture, and a process P that has read it: `reader` is that read. */
async function warmProcess(internals) {
  const scene = new Scenario();
  const create = createPicture(scene.scope, 'scene/a');
  await scene.commit(scene.process(), request([create]), 'setup');
  scene.item = create.item;
  const catalog = scene.process(QUICK, internals?.(scene.store));
  const reader = { kind: 'read', invocation: 'reader', process: 'P', request: null, startedAt: scene.store.mark() };
  reader.read = await as('reader', null, () => catalog.read());
  reader.deliveredAt = scene.store.mark();
  return { scene, catalog, reader };
}

/** Commits `value` as invocation A of process P: the outcome as the oracle takes it. */
async function commitAsA(scene, catalog, value) {
  const startedAt = scene.store.mark();
  const startedAtMs = scene.store.time();
  const { answer, error, queuedByMs } = await scene.commit(catalog, value, 'A');
  const asked = { ...value, payload: payloadOf(value.changes) };
  const times = { startedAt, startedAtMs, queuedByMs, deliveredAt: scene.store.mark(), budgets: QUICK };
  return { invocation: 'A', process: 'P', request: asked, answer, error, ...times };
}

/**
 * A creates its candidate; another writer adopts and commits it; the machine stands still, and the deadline comes
 * before A sends its root write. A's reconciliation reads the very root A would have written.
 */
async function proposalNeverSent() {
  const { scene, catalog, reader } = await warmProcess();
  const mine = scene.version(1);
  const adopted = async () => {
    await scene.commit(scene.process(), mine, 'adopter');
    scene.store.standStill(ORDINARY_MS);
  };
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), invocation: 'A', afterApply: adopted });
  const real = await commitAsA(scene, catalog, mine);
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  const calls = scene.calls('A').map((call) => call.op);
  assert.deepEqual(calls, ['get', 'putCreateOnly', 'get'], 'no root write was sent, and no entry was read');
  return { scene, real, reader };
}

test('the answer of a proposal the deadline kept from being sent is known; it needs all it stands on', T, async () => {
  const { scene, real, reader } = await proposalNeverSent();
  accepts(runOf(scene), [real], [reader]);
  const { log } = scene.store;
  const [base, create] = scene.calls('A');
  const withoutCall = (gone) => runOf(scene, { log: log.filter((call) => call !== gone) });
  const lost = { ...create, outcome: 'ambiguous' };
  const unanswered = runOf(scene, { log: log.map((call) => (call === create ? lost : call)) });
  rejects(runOf(scene), [real], [], /could not know/);
  rejects(withoutCall(base), [real], [reader], /could not know/);
  rejects(unanswered, [real], [reader], /could not know/);
});

test('a commit queued after the machine stood still has its deadlines from then, and no later', T, async () => {
  const { scene, reader } = await warmProcess();
  const now = () => {
    scene.store.standStill(100);
    return new Date();
  };
  const { store, scope } = scene;
  const internals = { process: newCatalogProcess(), onPhase: store.phase, clock: store.clock };
  const catalog = openCatalog({ store, scope, budgets: QUICK, now }, internals);
  const real = await commitAsA(scene, catalog, scene.version(1));
  assert.equal(real.answer?.result, 'applied');
  accepts(runOf(scene), [real], [reader]);
  const ordinary = store.phases.find(({ name, invocation }) => name === 'ordinary' && invocation === 'A');
  assert.ok(ordinary.endsAtMs > real.startedAtMs + 100 + ORDINARY_MS, 'counted from when it was queued');
  const later = (work) => (work === ordinary ? { ...work, endsAtMs: work.endsAtMs + 50 } : work);
  rejects(runOf(scene, { phases: store.phases.map(later) }), [real], [reader], /ends after its budget/);
});

/** Process internals whose clock stands still right after the look A takes before it sends its root write. */
const stillBeforeRootWrite = (store) => ({
  clock: {
    now() {
      const ms = store.clock.now();
      const last = store.log.at(-1);
      const isNext = last?.invocation === 'A' && last.op === 'putCreateOnly' && last.outcome === 'created';
      if (isNext && ++store.looksBeforeWrite === 2) store.standStill(ORDINARY_MS);
      return ms;
    },
  },
});

test('a call sent after a look before the deadline was in time; one sent after a later look was not', T, async () => {
  const { scene, catalog, reader } = await warmProcess((store) => {
    store.looksBeforeWrite = 0;
    return stillBeforeRootWrite(store);
  });
  const real = await commitAsA(scene, catalog, scene.version(1));
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  accepts(runOf(scene), [real], [reader]);
  const write = scene.calls('A').find((call) => call.op === 'putIfMatch');
  const ordinary = scene.store.phases.find(({ name, invocation }) => name === 'ordinary' && invocation === 'A');
  assert.ok(write.doneAtMs > ordinary.endsAtMs, 'it reached the store after the deadline');
  const late = { ...write, invokedAtMs: ordinary.endsAtMs };
  const log = scene.store.log.map((call) => (call === write ? late : call));
  rejects(runOf(scene, { log }), [real], [reader], /was sent after its reported work, ordinary/);
});

test('entries read in time teach nothing once the engine saw the deadline pass; without that they do', T, async () => {
  const { scene, catalog, reader } = await warmProcess();
  const mine = scene.version(1);
  await scene.commit(scene.process(), mine, 'elsewhere');
  const wasRead = (key) => ROOT.test(key) && scene.rules[0].taken === 1;
  scene.fault(
    { op: 'get', key: entryAt(3), invocation: 'A', afterApply: () => scene.store.standStill(ORDINARY_MS) },
    { op: 'get', key: wasRead, invocation: 'A', fault: 'unavailable', times: Infinity },
  );
  const real = await commitAsA(scene, catalog, mine);
  assertError(real, 'CATALOG_BUSY', false);
  accepts(runOf(scene), [real], [reader]);
  rejects(runOf(scene, { looks: [] }), [real], [reader], /established/);
});
