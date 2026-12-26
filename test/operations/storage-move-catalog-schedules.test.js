// The media catalog in every schedule of a storage move (docs/contracts/media-catalog.md §2.4), by the engine's own run
// over real storages: a run stopped after each of its steps and then resumed or cancelled, and read at each step by a
// server with an empty disk and by one that runs all the while; writes of a dead process landing at each step, in the
// storage the site leaves and in the one it moves back to. After each of them the site has one journal with every
// change it answered for, and no storage lost or changed a record. No step waits for the clock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { newCatalogProcess } from '../../dist/catalog/journal/catalog.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { catalogOf, createPicture, request } from '../catalog/journal-helpers.js';
import { s3Environment } from '../store/helpers.js';
import { HELD_WRITES, SCOPE, World, journalOf } from './storage-move-catalog-world.js';
import { localPlace, s3Place } from './storage-move-helpers.js';

/** Every step of a run, in order. */
const PHASES = [
  'bound',
  'copied',
  'verified',
  'converged',
  'final',
  'rebound',
  'fenced',
  'opened',
  'activated',
  'entry-committed',
  'committed',
  'swept',
];
const at = (phase) => PHASES.indexOf(phase);
const isFencedAt = (phase) => at(phase) >= at('rebound') && at(phase) <= at('activated');
const isSwitchedAt = (phase) => at(phase) > at('activated');
const LATE = 'STORAGE_MOVE_LATE_JOURNAL_ENTRY';

const env = await s3Environment();
const cleanups = [];
let dir;
let bucketNo = 0;

const folder = async () => (await localPlace(dir, `bucket-${(bucketNo += 1)}`)).config;
const bucket = async () => {
  const { config, cleanup } = await s3Place(env);
  cleanups.push(cleanup);
  return config;
};

/** A site on `kinds[0]` with `kinds[1]` to move to, for one test. */
async function worldOf(t, kinds = [folder, folder]) {
  const world = await World.make([await kinds[0](), await kinds[1]()]);
  t.after(() => world.close());
  return world;
}

/** The ids of the requests the journal of the site has applied, read by a server with an empty disk. */
async function appliedIn(world) {
  const { state } = await catalogOf(openStore(world.home), SCOPE).read();
  return Object.keys(state.requests).filter((id) => state.requests[id].result === 'applied');
}

before(async () => (dir = await mkdtemp(path.join(tmpdir(), 'catalog-schedules-'))));
after(async () => {
  closeLocalStores();
  for (const cleanup of cleanups) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

/** What holds right after a run stopped at `phase`, before anything goes on. */
async function requireStoppedAt(world, phase, running) {
  const [from, to] = world.places;
  assert.equal(world.home, isSwitchedAt(phase) ? to : from);
  assert.deepEqual(await world.coldPaths(), [...world.saved].sort(), 'a server with an empty disk');
  const seen = await world.observe(running);
  assert.deepEqual(seen, isFencedAt(phase) ? null : [...world.saved].sort(), 'a server that ran all the while');
  const { root } = await journalOf(to);
  assert.equal(root !== null, at(phase) >= at('activated'), 'only the activation writes the root');
  if (isFencedAt(phase)) await assert.rejects(world.save(`at/${phase}`, running), { code: 'STORAGE_MOVED' });
  else await world.save(`at/${phase}`, running);
}

/** After a move that ended: the new storage goes on from the old one's tip, in the epoch after its own. */
async function requireOneEpochOn(world, closed) {
  const { root } = await journalOf(world.home);
  assert.deepEqual([root.previous, root.opening.seq], [closed.epoch, closed.tip.seq + 1]);
}

const GOING_ON = {
  resumed: async (world) => {
    const closed = (await journalOf(world.places[0])).root;
    assert.equal(await world.run(), true);
    await requireOneEpochOn(world, closed);
  },
  'cancelled, and moved there again': async (world, running) => {
    await world.cancel();
    assert.deepEqual(await world.observe(running), [...world.saved].sort());
    await world.save('after/the-cancel', running);
    await world.requireWhole();
    const closed = (await journalOf(world.home)).root;
    assert.equal(await world.start(world.places[1]), true);
    await requireOneEpochOn(world, closed);
  },
};

describe('a run stopped after a step', { timeout: 600_000 }, () => {
  for (const phase of PHASES) {
    for (const [how, goOn] of Object.entries(GOING_ON)) {
      if (isSwitchedAt(phase) && how !== 'resumed') continue;
      test(`"${phase}", then ${how}`, async (t) => {
        const world = await worldOf(t);
        const running = newCatalogProcess();
        await world.observe(running);
        assert.equal(await world.start(world.places[1], { stopAt: phase }), false);
        await requireStoppedAt(world, phase, running);
        await goOn(world, running);
        await world.save('at/the-end', running);
        await world.requireWhole();
        assert.deepEqual([world.warnings(), (await journalOf(world.home)).quarantine], [[], []]);
      });
    }
  }
});

/** Whether a root that landed at `phase` was there when a run last looked at the storage the site leaves. */
const isCarried = (phase, isStopped) => at(phase) <= at(isStopped ? 'activated' : 'fenced');

/** Runs a move in which `land` happens at `phase`; `isStopped`: the run dies there and another ends the move. */
async function landingAt(world, to, { phase, land, isStopped, running, ...options }) {
  let hasLanded = false;
  const step = async (reached) => {
    if (reached === phase && !hasLanded) {
      hasLanded = true;
      await land();
    }
    await world.observe(running);
  };
  const ended = await world.start(to, { ...options, at: step, stopAt: isStopped ? phase : null });
  assert.equal(ended, !isStopped);
  if (isStopped) assert.equal(await world.run({ at: step }), true);
  assert.ok(hasLanded);
}

const MODES = [
  ['', false],
  [', where the run dies', true],
];

describe('a write of a dead process lands in the storage the site leaves', { timeout: 900_000 }, () => {
  for (const [what, hold] of Object.entries(HELD_WRITES)) {
    for (const phase of PHASES) {
      for (const [how, isStopped] of MODES) {
        test(`the ${what} of a commit at "${phase}"${how}`, async (t) => {
          const world = await worldOf(t);
          const asked = request([createPicture(SCOPE, 'late/one')]);
          const land = await hold(world.home, asked);
          const running = newCatalogProcess();
          await landingAt(world, world.places[1], { phase, land, isStopped, running });

          const applied = await appliedIn(world);
          for (const id of world.told) assert.ok(applied.includes(id), 'what a server was told is there');
          const carried = what === 'root' && isCarried(phase, isStopped);
          assert.equal(applied.includes(asked.id), carried, 'committed before the switch, or not at all');
          const isSeenLate = !carried && (what === 'root' || phase !== 'swept');
          assert.equal((await journalOf(world.home)).quarantine.length, isSeenLate ? 1 : 0);
          assert.deepEqual(world.warnings(), isSeenLate ? [LATE] : []);

          for (let sent = 0; sent < 2; sent += 1) await world.send(asked, running);
          await world.requireWhole();
        });
      }
    }
  }
});

describe('a write of a dead process lands in the storage the site moves back to', { timeout: 900_000 }, () => {
  /** A root there that names a change this journal never had: the move is refused, and the site stays. */
  const isRefused = (what, phase, isStopped) => what === 'root' && at(phase) <= at(isStopped ? 'opened' : 'converged');

  for (const [what, hold] of Object.entries(HELD_WRITES)) {
    for (const phase of PHASES) {
      for (const [how, isStopped] of MODES) {
        test(`the ${what} of a commit at "${phase}"${how}`, async (t) => {
          const world = await worldOf(t);
          const [first, second] = world.places;
          const asked = request([createPicture(SCOPE, 'earlier/life')]);
          const land = await hold(first, asked);
          const running = newCatalogProcess();
          await world.observe(running);
          assert.equal(await world.start(second), true);
          await world.save('there/one', running);

          const back = landingAt(world, first, { phase, land, isStopped, running, ontoPrevious: true });
          if (isRefused(what, phase, isStopped)) {
            await assert.rejects(back, { code: 'STORAGE_MOVE_JOURNAL_DIVERGED' });
            assert.equal(world.home, second);
            await world.cancel();
          } else {
            await back;
            assert.equal(world.home, first);
          }
          assert.ok(!(await appliedIn(world)).includes(asked.id), 'no part of the journal');
          await world.save('back/one', running);
          await world.send(asked, running);
          await world.requireWhole();
        });
      }
    }
  }
});

const PAIRS = {
  'two folders': [folder, folder],
  'a folder and a bucket': [folder, bucket],
  'two buckets': [bucket, bucket],
};

describe('there and back, twice', { skip: env.skip, timeout: 600_000 }, () => {
  for (const [pair, kinds] of Object.entries(PAIRS)) {
    test(`between ${pair}: writes of every earlier life land in the last one`, async (t) => {
      const world = await worldOf(t, kinds);
      const [first, second] = world.places;
      const running = newCatalogProcess();
      const lands = [];
      for (const [turn, to] of [second, first, second, first].entries()) {
        const asked = request([createPicture(SCOPE, `held/${turn}`)]);
        lands.push(await HELD_WRITES.entry(world.home, asked));
        assert.equal(await world.start(to, { ontoPrevious: turn > 0 }), true);
        await world.save(`turn/${turn}`, running);
        await world.requireWhole();
      }
      const { root } = await journalOf(world.home);
      // Entries: the founding, two pictures; then an epoch and a picture for each of the four moves.
      assert.equal(root.tip.seq, 3 + 4 * 2);
      for (const land of lands) assert.equal((await land()).status, 'created');
      assert.deepEqual((await journalOf(world.home)).root, root);
      await world.save('at/the-end', running);
      await world.requireWhole();
    });
  }
});
