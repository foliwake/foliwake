// The media catalog in every schedule of a storage move (docs/contracts/media-catalog.md §2.4), by the engine's own run
// over real storages: a run stopped after each of its steps and then resumed or cancelled, and writes of a dead process
// landing at each step in the storage the site leaves. Watched all the while by servers that keep the settings they
// started with. After each of them the site has one journal with every change it answered for, once and in order, and
// no storage lost or changed a record. No step waits for the clock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { EPOCH_KEY } from '../../dist/catalog/index.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { createPicture, recordAt, request } from '../catalog/journal-helpers.js';
import { s3Environment } from '../store/helpers.js';
import { HELD_WRITES, SCOPE, World, chainOf } from './storage-move-catalog-world.js';
import { localPlace, s3Place } from './storage-move-helpers.js';

/** Every step of a run, in order. */
const PHASES = [
  'bound',
  'copied',
  'verified',
  'converged',
  'opened',
  'final',
  'rebound',
  'fenced',
  'entry-committed',
  'committed',
  'swept',
];
const at = (phase) => PHASES.indexOf(phase);
const isSwitchedAt = (phase) => at(phase) > at('fenced');
const isFencedAt = (phase) => at(phase) >= at('rebound') && !isSwitchedAt(phase);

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

/** A site on `kinds[0]` with the other storages to move to, for one test. */
async function worldOf(t, kinds = [folder, folder], options = {}) {
  const places = [];
  for (const make of kinds) places.push(await make());
  const world = await World.make(places, options);
  t.after(() => world.close());
  return world;
}
const rootOf = (config) => recordAt(openStore(config), EPOCH_KEY);

before(async () => (dir = await mkdtemp(path.join(tmpdir(), 'catalog-schedules-'))));
after(async () => {
  closeLocalStores();
  for (const cleanup of cleanups) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

/** What holds right after a run stopped at `phase`, before anything goes on. `old` started before the move. */
async function requireStoppedAt(world, phase, old) {
  const [from, to] = world.places;
  assert.equal(world.home, isSwitchedAt(phase) ? to : from);
  const now = world.server();
  assert.deepEqual(await world.observe(old), at(phase) < at('rebound') ? world.log : null, 'a server from before');
  assert.deepEqual(await world.observe(now), isFencedAt(phase) ? null : world.log, 'a server started now');
  assert.deepEqual(await world.observe(await world.serverOnEmptyDisk()), world.log, 'a server with an empty disk');
  await world.requireNothingReplaced();
  if (isFencedAt(phase)) await assert.rejects(world.save(`at/${phase}`, now), { code: 'STORAGE_MOVED' });
  else await world.save(`at/${phase}`, now);
  if (at(phase) >= at('rebound')) await assert.rejects(world.save('stale', old), { code: 'STORAGE_MOVED' });
}

/** After a move that ended: the new storage goes on from the old one's tip, in the epoch after its own. */
async function requireOneEpochOn(world, closed) {
  const root = await rootOf(world.home);
  assert.deepEqual([root.previous, root.opening.seq], [closed.epoch, closed.tip.seq + 1]);
}

const GOING_ON = {
  resumed: async (world) => {
    assert.equal(await world.run(), true);
    await requireOneEpochOn(world, await rootOf(world.places[0]));
  },
  'cancelled, refused there again, and moved elsewhere': async (world, old, phase) => {
    await world.cancel();
    assert.deepEqual(await world.observe(old), world.log, 'its storage is the same as before');
    await world.save('after/the-cancel', old);
    await world.requireWhole();
    const [from, used, other] = world.places;
    if (at(phase) >= at('converged')) {
      await assert.rejects(world.start(used), { code: 'STORAGE_TARGET_USED' });
      assert.equal(world.home, from);
      await world.cancel();
    }
    assert.equal(await world.start(other), true);
    await requireOneEpochOn(world, await rootOf(from));
  },
};

describe('a run stopped after a step', { timeout: 600_000 }, () => {
  for (const phase of PHASES) {
    for (const [how, goOn] of Object.entries(GOING_ON)) {
      if (isSwitchedAt(phase) && how !== 'resumed') continue;
      test(`"${phase}", then ${how}`, async (t) => {
        const world = await worldOf(t, [folder, folder, folder]);
        const old = world.server();
        await world.observe(old);
        assert.equal(await world.start(world.places[1], { stopAt: phase }), false);
        await requireStoppedAt(world, phase, old);
        await goOn(world, old, phase);
        assert.equal(await world.observe(old), null, 'a server from before the move is refused for good');
        await world.save('at/the-end', world.server());
        await world.requireWhole();
      });
    }
  }
});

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
          const old = world.server();
          let hasLanded = false;
          const step = async (reached) => {
            if (reached === phase && !hasLanded) {
              hasLanded = true;
              await land();
            }
            await world.observe(old);
          };
          const ended = await world.start(world.places[1], { at: step, stopAt: isStopped ? phase : null });
          assert.equal(ended, !isStopped);
          if (isStopped) assert.equal(await world.run({ at: step }), true);

          // Committed before the entry was written: carried over. Else no part of the journal.
          const isCarried = what === 'root' && !isSwitchedAt(phase);
          if (isCarried) world.log.push(asked.id);
          await world.requireWhole();
          const now = world.server();
          for (let sent = 0; sent < 2; sent += 1) await world.send(asked, now);
          await world.requireWhole();
        });
      }
    }
  }
});

test('a server from before may not found a catalog while its storage is being moved back to', async (t) => {
  const world = await worldOf(t, [folder, folder], { pictures: 0 });
  const [first, second] = world.places;
  const old = world.server();
  assert.equal(await world.start(second), true);
  assert.equal(await world.start(first, { ontoPrevious: true, stopAt: 'fenced' }), false, 'without a catalog it may');
  await assert.rejects(world.save('lost', old), { code: 'STORAGE_MOVED' });
  assert.equal(await world.observe(old), null);
  await world.cancel();
  await world.save('kept', world.server());
  assert.deepEqual([await rootOf(first), (await chainOf(openStore(second))).length], [null, 1]);
  await world.requireWhole();
});

test('a storage the site left takes it back no more, and the site goes on where it is', async (t) => {
  const world = await worldOf(t);
  const [first, second] = world.places;
  assert.equal(await world.start(second), true);
  const root = await rootOf(first);
  await assert.rejects(world.start(first, { ontoPrevious: true }), { code: 'STORAGE_TARGET_USED' });
  await world.save('goes/on', world.server());
  await world.cancel();
  await world.requireWhole();
  assert.deepEqual(await rootOf(first), root);
});

const CHAINS = {
  'folders only': [folder, folder, folder, folder],
  'folders and buckets': [folder, bucket, folder, bucket],
  'buckets only': [bucket, bucket, bucket],
};

describe('move after move, each to new storage', { skip: env.skip, timeout: 600_000 }, () => {
  for (const [name, kinds] of Object.entries(CHAINS)) {
    test(`${name}: late writes of every earlier storage change nothing`, async (t) => {
      const world = await worldOf(t, kinds);
      const lands = [];
      for (const [turn, to] of world.places.slice(1).entries()) {
        const asked = request([createPicture(SCOPE, `held/${turn}`)]);
        lands.push(await HELD_WRITES.root(world.home, asked));
        assert.equal(await world.start(to), true);
        await world.save(`turn/${turn}`, world.server());
        await world.requireWhole();
      }
      for (const land of lands) assert.equal((await land()).status, 'ok', 'it lands in a storage nobody reads');
      await world.save('at/the-end', world.server());
      await world.requireWhole();
      assert.equal((await rootOf(world.home)).tip.seq, 1 + 2 + 2 * (kinds.length - 1) + 1);
    });
  }
});
