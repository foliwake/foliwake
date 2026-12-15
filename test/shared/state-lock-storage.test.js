// The state lease tracks nested calls with AsyncLocalStorage. Each instance that has run once stays
// registered for the life of the process, and every promise and fs call then pays for it, so a
// storage per lock made a long-running server slower with every publisher, sources or branches
// store it had opened. These tests count the storages that run code while stores open, take the
// lease and close many times: the count must not grow with the number of opens.
// Also: nested calls of one lock reuse its lease, and two locks nested in each other keep their own.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { createBranchManager } from '../../dist/branches/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createStateLock } from '../../dist/shared/state-lock.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const OPENS = 200;
const WARM_UP = 3;

// Every AsyncLocalStorage that has run code since the counter was installed.
const used = new Set();
const originalRun = AsyncLocalStorage.prototype.run;

function countStorages() {
  AsyncLocalStorage.prototype.run = function countedRun(...args) {
    used.add(this);
    return originalRun.apply(this, args);
  };
}

function restoreStorages() {
  AsyncLocalStorage.prototype.run = originalRun;
}

/** Storages in use after `times` more rounds of `round`. */
async function storagesAfter(times, round) {
  for (let i = 0; i < times; i++) await round(i);
  return used.size;
}

/** Warm-up rounds first (module-level storages start then), then many more: the count stays. */
async function assertConstantStorages(round) {
  const afterWarmUp = await storagesAfter(WARM_UP, round);
  const afterMany = await storagesAfter(OPENS, round);
  assert.equal(afterMany, afterWarmUp, `${afterMany - afterWarmUp} storages added by ${OPENS} opens`);
}

let dir;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lock-storage-'));
  countStorages();
});

after(async () => {
  restoreStorages();
  await rm(dir, { recursive: true, force: true });
});

describe('state lease storage: constant across opens', () => {
  test('a publisher opened, recovered and closed many times', async () => {
    const store = createMemoryStore();
    const dbPath = path.join(dir, 'publisher', 'publisher.sqlite');
    await assertConstantStorages(async () => {
      const publisher = await createPublisher({ store, dbPath, cwd: dir, settleDelayMs: 20 });
      try {
        await publisher.recover();
      } finally {
        publisher.close();
      }
    });
  });

  test('a sources lease taken many times', async () => {
    const site = { dbPath: path.join(dir, 'sources', 'state.sqlite'), lockWaitMs: 5000 };
    const now = () => new Date();
    await assertConstantStorages(() => withStateLease(site, 'sources sync', now, async () => 'ran'));
  });

  test('a branch manager opened, recovered and closed many times', async () => {
    const store = createMemoryStore();
    const dbPath = path.join(dir, 'branches', 'publisher.sqlite');
    await assertConstantStorages(async () => {
      const manager = await createBranchManager({ store, dbPath, lockWaitMs: 5000 });
      try {
        await manager.recover();
      } finally {
        manager.close();
      }
    });
  });
});

describe('state lease nesting', () => {
  const openDb = (name) => {
    const db = new DatabaseSync(path.join(dir, name));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    return db;
  };

  test("a nested call of the same lock reuses the caller's lease", async () => {
    const db = openDb('same.sqlite');
    try {
      const lock = createStateLock(db, { waitMs: 100, pollMs: 5 });
      const owners = await lock.run('outer', async () => {
        const outer = lock.holder().owner;
        const inner = await lock.run('inner', async () => lock.holder().owner);
        return { outer, inner };
      });
      assert.equal(owners.inner, owners.outer, 'one lease for both calls');
      assert.equal(lock.holder(), null, 'released after the outer call');
    } finally {
      db.close();
    }
  });

  test('two locks nested in each other keep separate leases', async () => {
    const dbA = openDb('a.sqlite');
    const dbB = openDb('b.sqlite');
    try {
      const a = createStateLock(dbA, { waitMs: 100, pollMs: 5 });
      const b = createStateLock(dbB, { waitMs: 100, pollMs: 5 });
      const seen = await a.run('a outer', () =>
        b.run('b inside a', async () => {
          const reused = await a.run('a again', async () => a.holder().owner);
          return { a: a.holder(), b: b.holder(), reused };
        }),
      );
      assert.ok(seen.b, 'the inner lock took its own lease inside the outer one');
      assert.equal(seen.b.command, 'b inside a');
      assert.notEqual(seen.b.owner, seen.a.owner, 'separate leases');
      assert.equal(seen.reused, seen.a.owner, 'the outer lock is still reused inside the inner one');
      assert.equal(a.holder(), null);
      assert.equal(b.holder(), null);
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  test('two locks on one database: a call of one inside the other waits for the lease', async () => {
    const db = openDb('shared.sqlite');
    try {
      const a = createStateLock(db, { waitMs: 50, pollMs: 5 });
      const b = createStateLock(db, { waitMs: 50, pollMs: 5 });
      const inner = a.run('a', () => b.run('b inside a', async () => 'ran'));
      await assert.rejects(inner, (error) => error.code === 'STATE_LOCKED', "b does not borrow a's lease");
      assert.equal(a.holder(), null);
    } finally {
      db.close();
    }
  });
});
