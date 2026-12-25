// One ledger per commit call (docs/contracts/media-catalog.md §3.4): once a call has applied the committed first
// record of its request id, nothing later loses it. Each row is a path by which the call authenticates that record
// (readiness, an ordinary catch-up, a bootstrap that follows another writer, the final reconciliation, its own root
// write) and a point at which it is interrupted right after: none; the deadline, at the replay's next look at the
// clock (the replay is dropped); or a later entry that replay refuses (a halt that latches). Every row answers the
// record, whichever exit the call leaves by; a halt still latches the process.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import { createPicture, request, tipOf, writeCandidate } from './journal-helpers.js';
import { GENESIS, QUICK, ROOT, Scenario, entryAt } from './scenario.js';

const T = { timeout: 120_000 };
const BUDGETS = { ...QUICK, commitMs: 30_000, reserveMs: 3_000, readinessMs: 30_000 };
/** Entries committed after the record: the replay looks at the clock again after it applied the record. */
const AFTER = 1_025;

/** Commits `count` requests of other callers, outside every fault and every log. */
async function bulk(scene, count) {
  const other = scene.clean();
  for (let n = 0; n < count; n += 1) await other.commit(request([createPicture(scene.scope, `bulk/${n}`, n)]));
}

/** Commits an entry that every check before replay accepts and replay refuses: an epoch.open inside its own epoch. */
async function commitRefused(scene) {
  const { root } = await tipOf(scene.base);
  const changes = [{ op: 'epoch.open', previous: root.epoch, last_seq: root.tip.seq, last_entry: root.tip.entry }];
  const entry = await writeCandidate(scene.base, scene.scope, changes);
  const tip = { seq: entry.seq, entry: digestBytes(canonicalBytes(entry)) };
  await scene.replaceRoot({ ...root, generation: root.generation + 1, tip });
}

/**
 * The interruptions: what is committed after the record, and whether the clock is armed by the call's get of the
 * key it reads last before the replay (from then on its first look is in time, every later one an hour late).
 */
const INTERRUPTIONS = {
  none: { after: async () => {}, arms: false },
  deadline: { after: (scene) => bulk(scene, AFTER), arms: true },
  evidence: { after: commitRefused, arms: false },
};

/** A row's clock, and the rule that arms it at the call's get of the key `at()` names (once it names one). */
function armedClock(scene, interruption) {
  const state = { at: null, armed: false, looks: 0 };
  const late = () => state.armed && ++state.looks > 1;
  const clock = { now: () => performance.now() + (late() ? 3_600_000 : 0) };
  const key = (value) => state.at?.test(value) === true;
  const arm = () => (state.armed = interruption.arms);
  scene.fault({ op: 'get', key, invocation: 'A', times: Infinity, onCall: () => !state.armed && arm() });
  return { state, clock };
}

/** Arms at the entry the root names as its tip now. */
async function atTip(scene, state) {
  state.at = entryAt((await scene.root()).tip.seq);
}

/** Each path: the request, the sequence of its record, and the commit of it as invocation `A`. */
const PATHS = {
  /** A process without state: readiness replays the journal cold and applies the record. */
  async readiness({ scene, interruption, budgets, clock, state }) {
    await scene.withPicture();
    const mine = scene.version(1);
    assert.equal((await scene.clean().commit(mine)).result, 'applied');
    await interruption.after(scene);
    state.at = GENESIS;
    const process = scene.process(budgets, { clock });
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /** A warm process: the round's catch-up applies the record another writer committed. */
  async 'catch-up'({ scene, interruption, budgets, clock, state }) {
    await scene.withPicture();
    const process = scene.process(budgets, { clock });
    await process.read();
    const mine = scene.version(1);
    assert.equal((await scene.clean().commit(mine)).result, 'applied');
    await interruption.after(scene);
    await atTip(scene, state);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /** A bootstrap whose founding root another writer wins, then commits the record: followed cold. */
  async bootstrap({ scene, interruption, budgets, clock, state }) {
    const mine = request([createPicture(scene.scope, 'first/a')]);
    const founded = async () => {
      assert.equal((await scene.clean().commit(mine)).result, 'applied');
      await interruption.after(scene);
      state.at = GENESIS;
    };
    scene.fault({ op: 'putCreateOnly', key: ROOT, invocation: 'A', onCall: founded });
    const process = scene.process(budgets, { clock });
    return { process, mine, seq: 2, outcome: await scene.commit(process, mine, 'A') };
  },

  /**
   * The call's candidate is adopted and committed by another writer before its root write, which then loses; at the
   * lost-round bound the final reconciliation's catch-up applies the record.
   */
  async reconciliation({ scene, interruption, budgets, clock, state }) {
    await scene.withPicture();
    const process = scene.process({ ...budgets, lostRounds: 1 }, { clock });
    await process.read();
    const adopter = async () => {
      await scene.clean().commit(request([createPicture(scene.scope, 'scene/adopter')]));
      await interruption.after(scene);
      await atTip(scene, state);
    };
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', onCall: adopter });
    const mine = scene.version(1);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /** The call's own root write: the record is applied and answered at once, before any other store call. */
  async 'own root write'({ scene, budgets, clock }) {
    await scene.withPicture();
    const process = scene.process(budgets, { clock });
    await process.read();
    const mine = scene.version(1);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /** The call's root write without an answer, its own proposed root read back: the same. */
  async 'own root write, reply lost'({ scene, budgets, clock }) {
    await scene.withPicture();
    const process = scene.process(budgets, { clock });
    await process.read();
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'ambiguous-after' });
    const mine = scene.version(1);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /**
   * The same write applied only after the call gave it up at the ordinary deadline: the reconciliation reads the
   * proposed root back. The entry it commits is the call's own, so a store that does not give it again hides nothing.
   */
  async 'own root write, landed after the deadline'({ scene, clock }) {
    await scene.withPicture();
    const process = scene.process(QUICK, { clock });
    await process.read();
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'hang', landAfterMs: 20 });
    scene.fault({ op: 'get', key: entryAt(3), invocation: 'A', fault: 'unavailable', times: Infinity });
    const mine = scene.version(1);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },

  /** The same with its reply and every read of the root right after it lost: a later round reads the root back. */
  async 'own root write, read back in a later round'({ scene, budgets, clock }) {
    await scene.withPicture();
    const process = scene.process(budgets, { clock });
    await process.read();
    const loseReads = () => scene.fault({ op: 'get', key: ROOT, invocation: 'A', fault: 'unavailable', times: 4 });
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'ambiguous-after', onCall: loseReads });
    scene.fault({ op: 'get', key: entryAt(3), invocation: 'A', fault: 'unavailable', times: Infinity });
    const mine = scene.version(1);
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  },
};

/**
 * The call's root write is refused, since another writer committed the very same candidate right before it: the root
 * it reads next has the bytes it proposed. No read of the entry is answered after that.
 */
const lostToTheSameRoot =
  (budgets) =>
  async ({ scene, clock }) => {
    await scene.withPicture();
    const process = scene.process(budgets, { clock });
    await process.read();
    const mine = scene.version(1);
    const sameCommit = async () => assert.equal((await scene.clean().commit(mine)).seq, 3);
    scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'A', onCall: sameCommit });
    scene.fault({ op: 'get', key: entryAt(3), invocation: 'A', fault: 'unavailable', times: Infinity });
    return { process, mine, seq: 3, outcome: await scene.commit(process, mine, 'A') };
  };
PATHS['own root write, lost to the same root, in the next round'] = lostToTheSameRoot(QUICK);
PATHS['own root write, lost to the same root, in the reconciliation'] = lostToTheSameRoot({ ...QUICK, lostRounds: 1 });

/** The rows: every path with every interruption it has (an own root write answers before any can come). */
const ROWS = Object.keys(PATHS).flatMap((path) =>
  (path.startsWith('own root write') ? ['none'] : Object.keys(INTERRUPTIONS)).map((name) => [path, name]),
);

/** What holds after the row: the interruption came, a halt latched, and the store holds the record answered. */
async function requireAfter(scene, row, name) {
  if (name === 'deadline') assert.ok(row.state.looks > 1, 'the deadline came while the journal was applied');
  if (name === 'evidence') {
    await assert.rejects(row.process.read(), (error) => error.code === 'CATALOG_INTEGRITY', 'latched');
    return;
  }
  const { status } = await scene.status(scene.clean(), row.mine);
  assert.deepEqual([status.status, status.seq], ['applied', row.seq], 'the store holds the record answered');
}

describe('a first record applied by a commit call is its answer, whatever interrupts the call after', () => {
  for (const [path, name] of ROWS) {
    test(`${path}, interrupted by ${name}`, T, async () => {
      const scene = new Scenario();
      const interruption = INTERRUPTIONS[name];
      const { state, clock } = armedClock(scene, interruption);
      const ran = await PATHS[path]({ scene, interruption, budgets: BUDGETS, clock, state });
      const shown = ran.outcome.error ? `${ran.outcome.error.code} ${JSON.stringify(ran.outcome.error.details)}` : '';
      assert.deepEqual(ran.outcome.answer, { result: 'applied', seq: ran.seq }, shown);
      await requireAfter(scene, { ...ran, state }, name);
    });
  }
});
