// Scenes for the history oracle on a machine that stands still at a chosen point (journal-oracle-stalls.test.js,
// journal-oracle-deadlines.test.js): a journal whose every call is logged, one process that has read it, a commit as
// the oracle takes it, and the run as it was logged or with one part of it changed.
import assert from 'node:assert/strict';

import { CatalogError, payloadOf } from '../../dist/catalog/index.js';
import { as } from './fault-store.js';
import { createPicture, request } from './journal-helpers.js';
import { checkHealthyRun } from './oracle.js';
import { QUICK, Scenario, entryAt } from './scenario.js';

/** The time of ordinary work: standing still this long at any point of it brings its deadline. */
export const ORDINARY_MS = QUICK.commitMs - QUICK.reserveMs;

export const accepts = (run, outcomes, others) => checkHealthyRun(run, run.scope, outcomes, others);
export const rejects = (run, outcomes, others, problem) =>
  assert.throws(() => checkHealthyRun(run, run.scope, outcomes, others), problem);

/** The outcome as an engine would give it that said busy instead. */
export const busyInstead = (outcome, submitted = 'maybe') => ({
  ...outcome,
  answer: undefined,
  error: new CatalogError('CATALOG_BUSY', 'forged', { submitted }),
});

/** What the oracle reads of a scene: its log, works and looks, with `changes` in place of some of them. */
export const runOf = (scene, changes = {}) => ({ ...scene.store, scope: scene.scope, ...changes });

/** A read of process P as invocation `name`, as the oracle's history takes it. */
export async function readAs(scene, catalog, name) {
  const read = { kind: 'read', invocation: name, process: 'P', request: null, startedAt: scene.store.mark() };
  read.read = await as(name, null, () => catalog.read());
  read.deliveredAt = scene.store.mark();
  return read;
}

/** A logged journal with one picture, and a process P that has read it: `reader` is that read. */
export async function warmProcess(internals) {
  const scene = new Scenario();
  const create = createPicture(scene.scope, 'scene/a');
  await scene.commit(scene.process(), request([create]), 'setup');
  scene.item = create.item;
  const catalog = scene.process(QUICK, internals?.(scene.store));
  return { scene, catalog, reader: await readAs(scene, catalog, 'reader') };
}

/** Commits `value` as one invocation, A of process P by default: the outcome as the oracle takes it. */
export async function commitAsA(scene, catalog, value, { name = 'A', process = 'P' } = {}) {
  const startedAt = scene.store.mark();
  const startedAtMs = scene.store.time();
  const { answer, error, queuedByMs } = await scene.commit(catalog, value, name);
  const asked = { ...value, payload: payloadOf(value.changes) };
  const times = { startedAt, startedAtMs, queuedByMs, deliveredAt: scene.store.mark(), budgets: QUICK };
  return { invocation: name, process, request: asked, answer, error, ...times };
}

/** Commits `value` in a process without a state: it replays the journal first. */
export const commitCold = (scene, value) => commitAsA(scene, scene.process(), value, { name: 'cold', process: 'C' });

/**
 * A creates its candidate; another writer adopts and commits it; the machine stands still, and the deadline comes
 * before A sends its root write. A's reconciliation reads the very root A would have written.
 */
export async function proposalNeverSent({ scene, catalog, reader }, seq = 3, mine = scene.version(1)) {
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
