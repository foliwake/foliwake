// Speed work package W1, end to end: in one long-lived integration process, the first command
// probes the store's conditional-write capabilities and later commands of the same store
// configuration reuse that success (no probe requests); the real conditional writes still happen
// (every Update still commits through its CAS). After an invalidation the next command probes again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { clearCapabilityCache, invalidateStoreCapabilities } from '../../dist/store/capability-cache.js';
import { A, createHarness, skipReason as skip } from './harness.js';

describe('capability probe reuse across integration commands (W1)', { skip }, () => {
  let h;
  let dir;
  before(async () => {
    h = await createHarness();
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-cap-reuse-'));
  });
  after(async () => {
    delete process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR;
    await h?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const reports = async () => {
    const files = (await readdir(dir)).filter((f) => f.includes('update-preview')).sort();
    return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(dir, f), 'utf8'))));
  };
  const probe = (report) => report.phases.find((p) => p.path.endsWith('/store.capabilities'));

  test('first command probes; the next reuses; an invalidation makes the next one probe again', async () => {
    clearCapabilityCache();
    process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR = dir;
    for (const title of ['Article A cap 1', 'Article A cap 2']) {
      await h.save(A.uuid, { title });
      const upd = await h.update([A]);
      assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    }
    invalidateStoreCapabilities(h.store);
    await h.save(A.uuid, { title: 'Article A cap 3' });
    assert.equal((await h.update([A])).state, 'preview-ready');
    delete process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR;
    const [first, second, third] = await reports();
    assert.equal(probe(first).counters['store.capabilities.probed'], 1);
    assert.equal(probe(first).counters['store.requests'], 19 + 3, 'the cold probe sends its 19 requests, then deletes its 3 objects');
    assert.equal(probe(second).counters['store.capabilities.cached'], 1);
    assert.equal(probe(second).counters['store.requests'] ?? 0, 0, 'a reused success sends no request');
    assert.ok(second.phases.some((p) => p.path.endsWith('/publisher.preview/cas')), 'the real CAS still runs');
    assert.equal(probe(third).counters['store.capabilities.probed'], 1, 'probed again after the invalidation');
  });
});
