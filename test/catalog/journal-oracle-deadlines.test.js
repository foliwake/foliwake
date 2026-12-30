// The history oracle on answers that stand or fall by one look at the clock or one read (oracle-deadlines.js,
// oracle-proposals.js). Each schedule stands still at one point (fault-store.js, `standStill`) and gets an answer the
// contract allows; the same history without the look or the read that allows it, or with an answer that look does not
// excuse, must be rejected.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CatalogError } from '../../dist/catalog/index.js';
import { as, gate } from './fault-store.js';
import { createPicture, request } from './journal-helpers.js';
import {
  ORDINARY_MS,
  accepts,
  commitAsA,
  commitCold,
  proposalNeverSent,
  rejects,
  runOf,
  warmProcess,
} from './oracle-scenes.js';
import { ENTRY, GENESIS, QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
const COLD = { name: 'cold', process: 'C' };

/** The clock of `store` that stands still for `ms` once, right after the first look `isPoint` picks. */
function clockStandingAfter(store, ms, isPoint) {
  let isDone = false;
  const now = () => {
    const at = store.clock.now();
    if (!isDone && isPoint(store.looks.at(-1))) {
      isDone = true;
      store.standStill(ms);
    }
    return at;
  };
  return { clock: { now } };
}

/** The looks of a scene without those of `invocation` at or after `ms`. */
const withoutLate = (scene, invocation, ms) =>
  scene.store.looks.filter((look) => look.invocation !== invocation || look.ms < ms);

const readinessOf = (scene, name) =>
  scene.store.phases.find((phase) => phase.name === 'readiness' && phase.invocation === name);

test('a founding root gives the state after its opening only to one that had the opening and genesis', T, async () => {
  const scene = new Scenario();
  scene.fault({ op: 'putCreateOnly', key: ROOT, invocation: 'stopped', fault: 'unavailable', times: Infinity });
  await scene.commit(scene.process(), request([createPicture(scene.scope, 'scene/stopped')]), 'stopped');
  const mine = request([createPicture(scene.scope, 'scene/a')]);
  const { real } = await proposalNeverSent({ scene, catalog: scene.process() }, 2, mine);
  accepts(runOf(scene), [real], []);
  for (const key of [entryAt(1), GENESIS]) {
    const isRead = (call) => call.invocation === 'A' && call.op === 'get' && key.test(call.key);
    assert.ok(scene.store.log.some(isRead), 'it read what the stopped bootstrap had written');
    const log = scene.store.log.filter((call) => !isRead(call));
    rejects(runOf(scene, { log }), [real], [], /could not know/);
  }
});

test('the time measured at the end of a readiness that was in time excuses no unavailable store', T, async () => {
  const { scene } = await warmProcess();
  const isCheck = (look) => {
    const last = scene.calls('cold').at(-1);
    return look.invocation === 'cold' && last !== undefined && GENESIS.test(last.key) && look.after >= last.answeredAt;
  };
  const catalog = scene.process(QUICK, clockStandingAfter(scene.store, QUICK.readinessMs, isCheck));
  const real = await commitAsA(scene, catalog, request([createPicture(scene.scope, 'scene/cold')]), COLD);
  assert.equal(real.answer?.result, 'applied');
  accepts(runOf(scene), [real], []);
  const { endsAtMs } = readinessOf(scene, 'cold');
  const ordinary = scene.store.phases.find(({ name, invocation }) => name === 'ordinary' && invocation === 'cold');
  assert.ok(ordinary.atMs > endsAtMs, 'readiness was measured longer than its budget');
  const beforeWork = {
    log: scene.store.log.filter((call) => call.invocation !== 'cold' || call.invokedAt < ordinary.at),
    phases: scene.store.phases.filter((phase) => phase !== ordinary),
  };
  const error = new CatalogError('STORE_UNAVAILABLE', 'forged', { submitted: false });
  const forged = { ...real, answer: undefined, error, deliveredAt: ordinary.at };
  rejects(runOf(scene, beforeWork), [forged], [], /no unknown read/);
});

test('a commit whose turn came after its deadline may be busy although its process knew the answer', T, async () => {
  const { scene, reader } = await warmProcess();
  const isQueued = (look) => look.invocation === 'A';
  const catalog = scene.process(QUICK, clockStandingAfter(scene.store, ORDINARY_MS, isQueued));
  const mine = scene.version(1);
  const process = { process: 'Q' };
  const first = await commitAsA(scene, catalog, mine, { ...process, name: 'first' });
  assert.equal(first.answer?.result, 'applied');
  const real = await commitAsA(scene, catalog, mine, process);
  assertError(real, 'CATALOG_BUSY', false);
  assert.equal(scene.calls('A').length, 0, 'it never ran');
  accepts(runOf(scene), [first, real], [reader]);
  const looks = withoutLate(scene, 'A', real.startedAtMs + ORDINARY_MS);
  rejects(runOf(scene, { looks }), [first, real], [reader], /from its process/);
  const maybe = { ...real, error: new CatalogError('CATALOG_BUSY', 'forged', { submitted: 'maybe' }) };
  rejects(runOf(scene), [first, maybe], [reader], /from its process/);
});

test('a whole replay stopped before it asked for entry 1 is no catch-up of the entries it read', T, async () => {
  const { scene } = await warmProcess();
  const mine = scene.version(1);
  await scene.commit(scene.process(), mine, 'elsewhere');
  const writer = scene.process();
  for (let seq = 4; seq <= 17; seq += 1) {
    await scene.commit(writer, request([createPicture(scene.scope, `scene/${seq}`)]), 'elsewhere');
  }
  // Sixteen reads run at once, all done in time. Entry 1 waits for the first answer, and its turn comes too late; the
  // other answers arrive after that.
  const late = gate();
  const standStill = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    scene.store.standStill(QUICK.readinessMs);
    setTimeout(late.open, 5);
  };
  const isOther = (key) => ENTRY.test(key) && !entryAt(17).test(key);
  scene.fault(
    { op: 'get', key: entryAt(17), invocation: 'cold', afterApply: standStill },
    { op: 'get', key: isOther, invocation: 'cold', times: 15, afterApply: () => late.promise },
  );
  const real = await commitCold(scene, mine);
  assertError(real, 'STORE_UNAVAILABLE', false);
  assert.ok(!scene.calls('cold').some((call) => entryAt(1).test(call.key)), 'entry 1 was never asked for');
  accepts(runOf(scene), [real], []);
  const looks = withoutLate(scene, 'cold', readinessOf(scene, 'cold').endsAtMs);
  rejects(runOf(scene, { looks }), [real], [], /no unknown read/);
});

test('a proposal counts as unsent only when a look at the clock shows its deadline had passed', T, async () => {
  const { scene, real, reader } = await proposalNeverSent(await warmProcess());
  accepts(runOf(scene), [real], [reader]);
  const looks = withoutLate(scene, 'A', real.startedAtMs + ORDINARY_MS);
  rejects(runOf(scene, { looks }), [real], [reader], /could not know/);
});

for (const [when, ms] of [
  ['its deadline', 0],
  ['the end of its round, over its deadline', ORDINARY_MS],
]) {
  test(`a root write missing from the log before ${when} was not kept from being sent`, T, async () => {
    const { scene, catalog, reader } = await warmProcess();
    const mine = scene.version(1);
    const adopt = async () => {
      await scene.commit(scene.process(), mine, 'adopter');
      scene.store.standStill(ms);
    };
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'unavailable', onCall: adopt });
    const real = await commitAsA(scene, catalog, mine);
    assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
    accepts(runOf(scene), [real], [reader]);
    const log = scene.store.log.filter((call) => call.invocation !== 'A' || call.op !== 'putIfMatch');
    rejects(runOf(scene, { log }), [real], [reader], /could not know/);
  });
}

test('a log no run can leave is rejected: time that runs back, or a work without its root read', T, async () => {
  const { scene } = await warmProcess();
  const real = await commitCold(scene, request([createPicture(scene.scope, 'scene/cold')]));
  accepts(runOf(scene), [real], []);
  const { log, looks } = scene.store;
  const [rootRead, entryRead] = scene.calls('cold');
  const later = { ...entryRead, invokedAtMs: entryRead.invokedAtMs + 0.5 };
  const shifted = log.map((call) => (call === entryRead ? later : call));
  rejects(runOf(scene, { log: shifted }), [real], [], /another time than its look|run backwards/);
  const back = looks.map((look, n) => (n === looks.length - 1 ? { ...look, ms: look.ms - 1000 } : look));
  rejects(runOf(scene, { looks: back }), [real], [], /the looks at the clock run backwards/);
  const early = { ...real, startedAtMs: looks.find((look) => look.invocation === 'cold').ms + 1 };
  rejects(runOf(scene), [{ ...early, queuedByMs: early.startedAtMs + 1 }], [], /did not look at its clock/);
  const secondRoot = scene.calls('cold').filter((call) => call.op === 'get' && ROOT.test(call.key))[1];
  for (const [root, work] of [
    [rootRead, 'readiness'],
    [secondRoot, 'ordinary'],
  ]) {
    const problem = new RegExp(`${work} did not begin with a read of the root`);
    rejects(runOf(scene, { log: log.filter((call) => call !== root) }), [real], [], problem);
  }
});

test('no answer excuses a catch-up from an entry the process never held, nor one from the wrong work', T, async () => {
  const { scene, catalog, reader } = await warmProcess();
  const mine = scene.version(1);
  await scene.commit(scene.process(), mine, 'elsewhere');
  scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'unavailable', times: Infinity });
  const real = await commitAsA(scene, catalog, request([createPicture(scene.scope, 'scene/b')]));
  assertError(real, 'CATALOG_BUSY', 'maybe');
  accepts(runOf(scene), [real], [reader]);
  const isGap = (call) => call.invocation === 'reader' && entryAt(2).test(call.key);
  const log = scene.store.log.filter((call) => !isGap(call));
  rejects(runOf(scene, { log }), [real], [reader], /caught up to 3 from an entry its process never held/);
  const error = new CatalogError('STORE_UNAVAILABLE', 'forged', { submitted: 'maybe' });
  rejects(runOf(scene), [{ ...real, error }], [reader], /STORE_UNAVAILABLE from reconciliation|no unknown read/);
});

/** A read of process P that fails, as the oracle's history takes it. */
async function failedRead(scene, catalog, name) {
  const read = { kind: 'read', invocation: name, process: 'P', request: null, startedAt: scene.store.mark() };
  await assert.rejects(
    as(name, null, () => catalog.read()),
    (error) => (read.error = error).code === 'STORE_UNAVAILABLE',
  );
  return { ...read, deliveredAt: scene.store.mark() };
}

const newPicture = (scene, path) => request([createPicture(scene.scope, path)]);
/** Operations of a process whose catch-up is stopped by its deadline as it applies what it read. */
const LOSING = {
  commit: (scene, catalog) => commitAsA(scene, catalog, newPicture(scene, 'scene/losing'), { name: 'losing' }),
  read: (scene, catalog) => failedRead(scene, catalog, 'losing'),
};

for (const [kind, lose] of Object.entries(LOSING)) {
  test(`a process whose ${kind} lost its state owes no answer from memory until it replays again`, T, async () => {
    const { scene, catalog, reader } = await warmProcess((store) => {
      const onPhase = (name, endsAtMs) => {
        store.phase(name, endsAtMs);
        if (name === 'readiness' && store.phases.at(-1).invocation === 'A') store.standStill(QUICK.readinessMs);
      };
      return { onPhase };
    });
    const mine = scene.version(1);
    const first = await commitAsA(scene, catalog, mine, { name: 'first' });
    await scene.commit(scene.process(), newPicture(scene, 'scene/elsewhere'), 'elsewhere');
    const applying = () => scene.rules[0].taken === 1;
    const standStill = () => scene.store.standStill(QUICK.readinessMs);
    scene.fault(
      { op: 'get', key: entryAt(4), invocation: 'losing', afterApply: standStill },
      { op: 'get', key: (key) => ROOT.test(key) && applying(), invocation: 'losing', fault: 'unavailable', times: 9 },
    );
    const losing = await lose(scene, catalog);
    const real = await commitAsA(scene, catalog, mine);
    assertError(real, 'STORE_UNAVAILABLE', false);
    assert.equal(scene.calls('A').length, 0, 'its readiness ended before the root read');
    accepts(runOf(scene), [first, real], [reader, losing]);
    const entry = scene.calls('losing').find((call) => entryAt(4).test(call.key));
    const failed = { ...entry, outcome: 'unavailable', returned: undefined };
    const log = scene.store.log.map((call) => (call === entry ? failed : call));
    rejects(runOf(scene, { log }), [first, real], [reader, losing], /from its process/);
    rejects(runOf(scene), [first, real], [reader], /from its process/);
  });
}

test(
  'a state lost and replayed again is held again, also when the replay ended just before its deadline',
  T,
  async () => {
    const { scene, catalog, reader } = await warmProcess();
    const mine = scene.version(1);
    const first = await commitAsA(scene, catalog, mine, { name: 'first' });
    await scene.commit(scene.process(), newPicture(scene, 'scene/four'), 'elsewhere');
    const standStill = () => scene.store.standStill(ORDINARY_MS);
    scene.fault({ op: 'get', key: entryAt(4), invocation: 'losing', afterApply: standStill });
    const losing = await LOSING.commit(scene, catalog);
    assertError(losing, 'CATALOG_BUSY', false);
    await scene.commit(scene.process(), newPicture(scene, 'scene/five'), 'elsewhere');
    const next = await commitAsA(scene, catalog, newPicture(scene, 'scene/six'));
    assert.deepEqual(next.answer, { result: 'applied', seq: 6 });
    const again = await commitAsA(scene, catalog, mine, { name: 'again' });
    assert.equal(scene.calls('again').length, 0, 'answered from the state replayed again');
    const lastLook = scene.store.looks.findLast((look) => look.invocation === 'losing');
    const isLast = (work) => work.name === 'reconciliation' && work.invocation === 'losing';
    const justInTime = (work) => (isLast(work) ? { ...work, endsAtMs: lastLook.ms + 0.5 } : work);
    const phases = scene.store.phases.map(justInTime);
    const others = [reader, first, losing];
    for (const run of [runOf(scene), runOf(scene, { phases })]) {
      accepts(run, [next, again], others);
      const busy = {
        ...again,
        answer: undefined,
        error: new CatalogError('CATALOG_BUSY', 'forged', { submitted: false }),
      };
      rejects(run, [busy], [...others, next], /from its process/);
    }
  },
);

test('a process whose founding root lost its reply, and was read back, has checked genesis', T, async () => {
  const scene = new Scenario();
  const catalog = scene.process();
  const create = createPicture(scene.scope, 'scene/a');
  scene.fault({ op: 'putCreateOnly', key: ROOT, invocation: 'founder', fault: 'ambiguous-after' });
  const founder = await commitAsA(scene, catalog, request([create]), { name: 'founder' });
  scene.item = create.item;
  const mine = scene.version(1);
  await scene.commit(scene.process(), mine, 'elsewhere');
  const standStill = () => scene.store.standStill(ORDINARY_MS);
  scene.fault({ op: 'get', key: entryAt(3), invocation: 'A', afterApply: standStill });
  const real = await commitAsA(scene, catalog, mine);
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  const reads = scene.calls('A').map((call) => call.key);
  assert.ok(
    reads.some((key) => entryAt(1).test(key)),
    'it replayed the journal whole',
  );
  assert.ok(!reads.some((key) => GENESIS.test(key)), 'and did not ask for genesis again');
  await scene.commit(scene.process(), newPicture(scene, 'scene/four'), 'elsewhere');
  const next = await commitAsA(scene, catalog, newPicture(scene, 'scene/five'), { name: 'next' });
  assert.deepEqual(next.answer, { result: 'applied', seq: 5 });
  accepts(runOf(scene), [founder, real, next], []);
  const isBack = (call) => call.invocation === 'founder' && call.op === 'get' && ROOT.test(call.key);
  const log = scene.store.log.filter((call) => !isBack(call));
  rejects(runOf(scene, { log }), [next], [founder, real], /never held/);
});

test('a catch-up whose last sending failed did not lose the state, whatever the time after it', T, async () => {
  const { scene, catalog, reader } = await warmProcess();
  for (const path of ['scene/three', 'scene/four']) {
    await scene.commit(scene.process(), newPicture(scene, path), 'elsewhere');
  }
  const standStill = () => scene.store.standStill(ORDINARY_MS);
  // Each sending of the catch-up loses another of its two reads; the deadline comes with the second.
  scene.fault(
    { op: 'get', key: entryAt(3), invocation: 'A', fault: 'unavailable' },
    { op: 'get', key: entryAt(4), invocation: 'A' },
    { op: 'get', key: entryAt(4), invocation: 'A', fault: 'unavailable', onCall: standStill },
  );
  const real = await commitAsA(scene, catalog, newPicture(scene, 'scene/five'));
  assertError(real, 'CATALOG_BUSY', false);
  assert.ok(!scene.calls('A').some((call) => entryAt(2).test(call.key)), 'it caught up from the state it had');
  accepts(runOf(scene), [real], [reader]);
});
