// The history oracle on a machine that stands still at a bad moment (oracle.js, oracle-phases.js, oracle-proposals.js).
// The journal decides by the last look it took at its clock, so between that look and what follows any time may pass.
// Each schedule here stands still at one such point (fault-store.js, `standStill`: the clock moves on, nothing waits),
// gets an answer the contract allows, and must be accepted; and the same run changed to one a faulty engine could
// give, without what made it allowed, must be rejected.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CatalogError, EPOCH_KEY, payloadOf } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { as } from './fault-store.js';
import { createPicture, request } from './journal-helpers.js';
import { checkHealthyRun } from './oracle.js';
import { GENESIS, QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
/** The time of ordinary work: standing still this long at any point of it brings its deadline. */
const ORDINARY_MS = QUICK.commitMs - QUICK.reserveMs;

const accepts = (run, outcomes, others) => checkHealthyRun(run, run.scope, outcomes, others);
const rejects = (run, outcomes, others, problem) =>
  assert.throws(() => checkHealthyRun(run, run.scope, outcomes, others), problem);

/** The outcome as an engine would give it that said busy instead. */
const busyInstead = (outcome) => ({
  ...outcome,
  answer: undefined,
  error: new CatalogError('CATALOG_BUSY', 'forged', { submitted: 'maybe' }),
});

/** What the oracle reads of a scene: its log, works and looks, with `changes` in place of some of them. */
const runOf = (scene, changes = {}) => ({ ...scene.store, scope: scene.scope, ...changes });

/** A read of process P as invocation `name`, as the oracle's history takes it. */
async function readAs(scene, catalog, name) {
  const read = { kind: 'read', invocation: name, process: 'P', request: null, startedAt: scene.store.mark() };
  read.read = await as(name, null, () => catalog.read());
  read.deliveredAt = scene.store.mark();
  return read;
}

/** A logged journal with one picture, and a process P that has read it: `reader` is that read. */
async function warmProcess(internals) {
  const scene = new Scenario();
  const create = createPicture(scene.scope, 'scene/a');
  await scene.commit(scene.process(), request([create]), 'setup');
  scene.item = create.item;
  const catalog = scene.process(QUICK, internals?.(scene.store));
  return { scene, catalog, reader: await readAs(scene, catalog, 'reader') };
}

/** Commits `value` as one invocation, A of process P by default: the outcome as the oracle takes it. */
async function commitAsA(scene, catalog, value, { name = 'A', process = 'P' } = {}) {
  const startedAt = scene.store.mark();
  const startedAtMs = scene.store.time();
  const { answer, error, queuedByMs } = await scene.commit(catalog, value, name);
  const asked = { ...value, payload: payloadOf(value.changes) };
  const times = { startedAt, startedAtMs, queuedByMs, deliveredAt: scene.store.mark(), budgets: QUICK };
  return { invocation: name, process, request: asked, answer, error, ...times };
}

/** Commits `value` in a process without a state: it replays the journal first. */
const commitCold = (scene, value) => commitAsA(scene, scene.process(), value, { name: 'cold', process: 'C' });

/**
 * A creates its candidate; another writer adopts and commits it; the machine stands still, and the deadline comes
 * before A sends its root write. A's reconciliation reads the very root A would have written.
 */
async function proposalNeverSent({ scene, catalog, reader }, seq = 3) {
  const mine = scene.version(1);
  const adopted = async () => {
    await scene.commit(scene.process(), mine, 'adopter');
    scene.store.standStill(ORDINARY_MS);
  };
  scene.fault({ op: 'putCreateOnly', key: entryAt(seq), invocation: 'A', afterApply: adopted });
  const real = await commitAsA(scene, catalog, mine);
  assert.deepEqual(real.answer, { result: 'applied', seq });
  const calls = scene.calls('A').map((call) => call.op);
  assert.deepEqual(calls.slice(-2), ['putCreateOnly', 'get'], 'no root write was sent, and no entry was read after');
  return { scene, real, reader };
}

test('the answer of a proposal the deadline kept from being sent is known; it needs all it stands on', T, async () => {
  const { scene, real, reader } = await proposalNeverSent(await warmProcess());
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

test('busy after the root it had decided to write was read back is rejected', T, async () => {
  const { scene, real, reader } = await proposalNeverSent(await warmProcess());
  rejects(runOf(scene), [busyInstead(real)], [reader], /established/);
});

for (const catchesUp of ['A', 'catcher']) {
  test(`a proposal over a catch-up of ${catchesUp} that skipped an entry is no knowledge`, T, async () => {
    const warm = await warmProcess();
    const { scene, catalog, reader } = warm;
    for (const path of ['scene/three', 'scene/four']) {
      await scene.commit(scene.process(), request([createPicture(scene.scope, path)]), 'elsewhere');
    }
    const others = catchesUp === 'A' ? [reader] : [reader, await readAs(scene, catalog, catchesUp)];
    const { real } = await proposalNeverSent(warm, 5);
    accepts(runOf(scene), [real], others);
    const isSkipped = (call) => call.invocation === catchesUp && call.op === 'get' && entryAt(3).test(call.key);
    assert.equal(scene.store.log.filter(isSkipped).length, 1, 'the catch-up read entry 3');
    const log = scene.store.log.filter((call) => !isSkipped(call));
    rejects(runOf(scene, { log }), [real], others, /could not know/);
  });
}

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
  const pausedAfter = { ...real, queuedByMs: real.queuedByMs + 100 };
  accepts(runOf(scene), [pausedAfter], [reader]);
  rejects(runOf(scene, { phases: store.phases.map(later) }), [pausedAfter], [reader], /ends after its budget/);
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

test('a second send in the step of the first, without a look of its own, is rejected', T, async () => {
  const { scene, catalog, reader } = await warmProcess();
  const { store } = scene;
  const sendAgain = () => {
    store.standStill(ORDINARY_MS);
    void store.get(EPOCH_KEY);
  };
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), invocation: 'A', onCall: sendAgain });
  const real = await commitAsA(scene, catalog, scene.version(1));
  assertError(real, 'CATALOG_BUSY', 'maybe');
  rejects(runOf(scene), [real], [reader], /was sent without a look at the clock of its own/);
});

test('a look at the clock counts for its own invocation only', T, async () => {
  const { store } = new Scenario();
  await as('looks', null, () => {
    store.clock.now();
    return as('sends', null, () => store.get(EPOCH_KEY));
  });
  assert.equal(store.log.at(-1).hasLook, false);
});

test('a deadline of readiness or of the reconciliation 1 ms off its budget is rejected', T, async () => {
  const { scene, real, reader } = await proposalNeverSent(await warmProcess());
  const cold = await commitCold(scene, request([createPicture(scene.scope, 'scene/cold')]));
  for (const [name, outcome] of [
    ['readiness', cold],
    ['reconciliation', real],
  ]) {
    accepts(runOf(scene), [outcome], [reader]);
    for (const ms of [-1, 1]) {
      const isMine = (work) => work.name === name && work.invocation === outcome.invocation;
      const moved = (work) => (isMine(work) ? { ...work, endsAtMs: work.endsAtMs + ms } : work);
      const phases = scene.store.phases.map(moved);
      rejects(runOf(scene, { phases }), [outcome], [reader], /another (budget|deadline)/);
    }
  }
});

test('a cold commit that saw its readiness end right after its last read may say the store was late', T, async () => {
  const { scene } = await warmProcess();
  const mine = scene.version(1);
  await scene.commit(scene.process(), mine, 'elsewhere');
  const standStill = () => scene.store.standStill(QUICK.readinessMs);
  scene.fault({ op: 'get', key: GENESIS, invocation: 'cold', afterApply: standStill });
  const real = await commitCold(scene, mine);
  assertError(real, 'STORE_UNAVAILABLE', false);
  assert.ok(
    scene.calls('cold').every((call) => call.outcome === 'ok'),
    'every read was answered',
  );
  accepts(runOf(scene), [real], []);
  rejects(runOf(scene, { looks: [] }), [real], [], /established|no unknown read/);
});
