// Deploy-session capability grants (capability-session.ts): inside one session a successful probe
// of a configuration is reused by later opens whatever the process cache's TTL, until the session's
// hard lifetime ends or an invalidation revokes it; nothing outside the session sees the grant.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { withCapabilitySession } from '@foliwake/versioned-repository/store';
import { clearCapabilityCache, ensureStoreCapabilities, invalidateStoreCapabilities } from '../../dist/store/capability-cache.js';
import { createS3Store } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';

beforeEach(() => clearCapabilityCache());

const s3 = (fake) => createS3Store({ ...fake.options, throttleDelayMs: 1 });
const NO_CACHE = { ttlMs: 0 }; // the process cache off: only the session can reuse

test('inside a session the first success is reused, even with the process cache off', async () => {
  const fake = fakeS3();
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).cached, false);
    const probe = fake.state.requests;
    const again = await ensureStoreCapabilities(s3(fake), NO_CACHE);
    assert.equal(again.ok, true);
    assert.equal(again.cached, true);
    assert.equal(fake.state.requests, probe, 'no second probe in the session');
  });
});

test('outside the session (before, after, or another session) nothing is granted', async () => {
  const fake = fakeS3();
  await withCapabilitySession(() => ensureStoreCapabilities(s3(fake), NO_CACHE));
  assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).cached, false, 'after the session ended');
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).cached, false, 'a new session probes again');
  });
});

test('the hard lifetime ends the grant, also in the middle of the session', async () => {
  const fake = fakeS3();
  let t = 0;
  await withCapabilitySession(async () => {
    await ensureStoreCapabilities(s3(fake), NO_CACHE);
    t = 999;
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).cached, true);
    t = 1000;
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).cached, false, 'probed again at the end of the lifetime');
  }, { lifetimeMs: 1000, now: () => t });
});

test('an invalidation revokes the grant; a failed probe is never granted; force always probes', async () => {
  const fake = fakeS3();
  await withCapabilitySession(async () => {
    const store = s3(fake);
    await ensureStoreCapabilities(store, NO_CACHE);
    invalidateStoreCapabilities(store);
    assert.equal((await ensureStoreCapabilities(store, NO_CACHE)).cached, false, 'revoked');
    assert.equal((await ensureStoreCapabilities(store, { ...NO_CACHE, force: true })).cached, false, 'force probes');
  });
  const broken = fakeS3({ ignoreConditions: true });
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(broken), NO_CACHE)).ok, false);
    const next = await ensureStoreCapabilities(s3(broken), NO_CACHE);
    assert.equal(next.ok, false);
    assert.equal(next.cached, false, 'a failure is never granted');
  });
});

test('a forced check that fails revokes the session grant: the next ordinary check probes and refuses', async () => {
  const fake = fakeS3();
  const failing = async () => ({ ok: false, failures: ['C1: forced failure'], prefix: '_probe/x/' });
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).ok, true);
    assert.equal((await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, force: true, probe: failing })).ok, false);
    const next = await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, probe: failing });
    assert.equal(next.cached, false, 'the grant is gone');
    assert.equal(next.ok, false);
  });
});

test("an invalidation while a probe runs (process cache off) is not undone by that probe's late success", async () => {
  const fake = fakeS3();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return { ok: true, failures: [], prefix: '_probe/slow/' };
  };
  await withCapabilitySession(async () => {
    const store = s3(fake);
    const running = ensureStoreCapabilities(store, { ...NO_CACHE, probe: slow });
    invalidateStoreCapabilities(store);
    release();
    assert.equal((await running).ok, true, 'the caller still gets its own result');
    const next = await ensureStoreCapabilities(store, NO_CACHE);
    assert.equal(next.cached, false, 'no grant from a probe that an invalidation overtook');
  });
});

test('a forced probe that throws (process cache off) revokes the grant too', async () => {
  const fake = fakeS3();
  const throwing = async () => {
    throw new Error('probe could not run');
  };
  const failing = async () => ({ ok: false, failures: ['C1: failure'], prefix: '_probe/x/' });
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(fake), NO_CACHE)).ok, true);
    await assert.rejects(ensureStoreCapabilities(s3(fake), { ...NO_CACHE, force: true, probe: throwing }), /could not run/);
    const next = await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, probe: failing });
    assert.equal(next.cached, false, 'the grant is gone');
    assert.equal(next.ok, false);
  });
});

test("a failure in another session moves the generation: an older pending success grants nothing", async () => {
  const fake = fakeS3();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return { ok: true, failures: [], prefix: '_probe/slow/' };
  };
  const failing = async () => ({ ok: false, failures: ['C1: failure'], prefix: '_probe/x/' });
  let pendingInA;
  const sessionA = withCapabilitySession(async () => {
    pendingInA = ensureStoreCapabilities(s3(fake), { ...NO_CACHE, probe: slow });
    assert.equal((await pendingInA).ok, true);
    const next = await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, probe: failing });
    assert.equal(next.cached, false, 'no grant from the success that started before the failure');
  });
  await withCapabilitySession(async () => {
    assert.equal((await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, probe: failing })).ok, false);
  });
  release();
  await sessionA;
});

test('a failed forced check (process cache off) also drops the cached success of the process cache', async () => {
  const fake = fakeS3();
  const failing = async () => ({ ok: false, failures: ['C1: failure'], prefix: '_probe/x/' });
  assert.equal((await ensureStoreCapabilities(s3(fake))).ok, true);
  assert.equal((await ensureStoreCapabilities(s3(fake))).cached, true, 'cached by the process cache');
  assert.equal((await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, force: true, probe: failing })).ok, false);
  const next = await ensureStoreCapabilities(s3(fake));
  assert.equal(next.cached, false, 'the earlier cached success is gone');
});

test('an older pending probe does not populate the process cache after a failure', async () => {
  const fake = fakeS3();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return { ok: true, failures: [], prefix: '_probe/slow/' };
  };
  const failing = async () => ({ ok: false, failures: ['C1: failure'], prefix: '_probe/x/' });
  const pending = ensureStoreCapabilities(s3(fake), { probe: slow });
  assert.equal((await ensureStoreCapabilities(s3(fake), { ...NO_CACHE, force: true, probe: failing })).ok, false);
  release();
  assert.equal((await pending).ok, true, 'its caller still gets its own result');
  assert.equal((await ensureStoreCapabilities(s3(fake))).cached, false, 'nothing was cached from it');
});
