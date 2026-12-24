// `branches.list()` reads its branches from the store a bounded number at a time: rows stay in name
// order, a branch whose label is not its own is left out, and any other failure is that of the first
// failing branch by name, as when they were read one after another. Within a branch, the selection's
// failure wins over the host's, and a database failure rejects the list instead of throwing.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import {
  BranchError,
  branchHostKey,
  branchLabel,
  branchRefKey,
  createBranchManager,
  readableHostName,
  selectionKey,
} from '../../dist/branches/index.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { cleanup, fakeCode, readJson, setup, sha } from './helpers.js';

after(cleanup);

/** At most this many branches are read at once (LIST_READS_AT_ONCE); each has up to two reads in flight. */
const BRANCHES_AT_ONCE = 8;
const READS_PER_BRANCH = 2;

const names = Array.from({ length: 20 }, (_, i) => `feature-${String(i).padStart(2, '0')}`);

/** Branches selected through one manager; the listing manager is opened on the same database later. */
async function selectedSite() {
  const { store, dbPath, manager } = await setup();
  const code = await fakeCode(store);
  for (const branch of names) {
    const result = await manager.select({ branch, codeRelease: code, sourceRevision: sha(), requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));
  }
  const sequential = await resolvedOneByOne(manager);
  manager.close();
  return { store, dbPath, sequential };
}

/** The list as reading the branches one after another gives it: each `resolve()` awaited in name order. */
async function resolvedOneByOne(manager) {
  const rows = [];
  for (const branch of [manager.defaultBranch, ...names].sort()) {
    const resolved = await manager.resolve(branch).catch((error) => {
      if (error instanceof BranchError) return null;
      throw error;
    });
    if (resolved) rows.push({ ...resolved, isDefault: branch === manager.defaultBranch });
  }
  return rows;
}

/**
 * The store with slow reads that counts how many are in flight. `failOn` makes a key's read fail, `slowOn`
 * delays it (ms).
 */
function countingStore(store, { failOn = new Map(), slowOn = new Map() } = {}) {
  const counts = { inFlight: 0, max: 0 };
  const get = async (key, ...rest) => {
    counts.inFlight += 1;
    counts.max = Math.max(counts.max, counts.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, slowOn.get(key) ?? 5));
      if (failOn.has(key)) throw failOn.get(key);
      return await store.get(key, ...rest);
    } finally {
      counts.inFlight -= 1;
    }
  };
  const wrapped = new Proxy(store, { get: (target, prop) => (prop === 'get' ? get : Reflect.get(target, prop)) });
  return { wrapped, counts };
}

async function listThrough(site, faults) {
  const { wrapped, counts } = countingStore(site.store, faults);
  const manager = await createBranchManager({ store: wrapped, dbPath: site.dbPath });
  try {
    return { rows: await manager.list(), counts };
  } finally {
    manager.close();
  }
}

const refKey = (branch) => branchRefKey(branchLabel(branch));

describe('branch list: bounded concurrent reads', () => {
  test('reads several branches at once, never more than the bound; rows as when read one by one', async () => {
    const site = await selectedSite();
    const { rows, counts } = await listThrough(site);
    assert.ok(counts.max >= BRANCHES_AT_ONCE, `reads overlap: at most ${counts.max} in flight`);
    assert.ok(counts.max <= BRANCHES_AT_ONCE * READS_PER_BRANCH, `bounded: ${counts.max} in flight`);
    assert.equal(counts.inFlight, 0, 'every read settled');
    assert.deepEqual(rows, site.sequential);
    assert.deepEqual(
      rows.map((row) => row.branch),
      names,
      'the default branch has no ref here',
    );
  });

  test('a branch whose label holds another branch is left out; the others stay in order', async () => {
    const site = await selectedSite();
    const ref = await readJson(site.store, refKey('feature-05'));
    const got = await site.store.get(refKey('feature-05'));
    const taken = canonicalBytes({ ...ref, branch: 'feature/05' });
    assert.equal(
      (await site.store.putIfMatch(refKey('feature-05'), taken, got.token, 'application/json')).status,
      'ok',
    );
    const { rows } = await listThrough(site);
    assert.deepEqual(
      rows,
      site.sequential.filter((row) => row.branch !== 'feature-05'),
    );
  });

  test('another failure rejects the list: the first failing branch by name, whatever fails first', async () => {
    const site = await selectedSite();
    const early = new Error('store failed for feature-03');
    const late = new Error('store failed for feature-17');
    const failOn = new Map([
      [refKey('feature-17'), late],
      [refKey('feature-03'), early],
    ]);
    // feature-03 fails last in time: its read is slow, feature-17's starts and fails before it ends.
    const slowOn = new Map([[refKey('feature-03'), 80]]);
    await assert.rejects(listThrough(site, { failOn, slowOn }), (error) => error === early);
  });

  test('a branch whose selection and host reads both fail: the selection error wins', async () => {
    const site = await selectedSite();
    const branch = 'feature-04';
    const ref = await readJson(site.store, refKey(branch));
    const selectionFailed = new Error('selection read failed');
    const hostFailed = new Error('host read failed');
    const failOn = new Map([
      [selectionKey(branchLabel(branch), ref.selection), selectionFailed],
      [branchHostKey(readableHostName(branch)), hostFailed],
    ]);
    // The host read fails first in time; the selection read is slow.
    const slowOn = new Map([[selectionKey(branchLabel(branch), ref.selection), 60]]);
    await assert.rejects(listThrough(site, { failOn, slowOn }), (error) => error === selectionFailed);
  });

  test('a database failure rejects the list; it never throws synchronously', async () => {
    const site = await selectedSite();
    const manager = await createBranchManager({ store: site.store, dbPath: site.dbPath });
    manager.close(); // its database is closed: reading the known branches fails
    let listed;
    assert.doesNotThrow(() => {
      listed = manager.list();
    });
    assert.ok(listed instanceof Promise);
    await assert.rejects(listed, (error) => !(error instanceof BranchError));
  });
});
