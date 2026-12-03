// Opt-in integration timings (preview-preserve WP2): with FOLIWAKE_INTEGRATION_TIMINGS_DIR set, each
// worker command writes one #36-format report (phase names and numbers only); outcomes are unchanged,
// no secret or content enters the report, and an unwritable directory is only a logged warning.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { A, FIXTURE_TOKEN, FRESH_TOKEN, REVIEW_PASS, SERVICE_TOKEN, createHarness, skipReason as skip } from './harness.js';

describe('integration worker timings (opt-in)', { skip }, () => {
  let h;
  let dir;
  before(async () => {
    h = await createHarness();
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-int-timings-'));
  });
  after(async () => {
    delete process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR;
    await h?.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('a report per command with the pre-publisher phases; no secrets; outcome unchanged', async () => {
    process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR = dir;
    const { target, record } = await h.reviewed([A]);
    const done = await h.publish(record.recordId, [A]);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    delete process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR;
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files.map((f) => f.replace(/^\d+-/, '').replace(/-[^-]+\.json$/, '')), ['update-preview', 'confirm-review', 'publish-reviewed']);
    const texts = await Promise.all(files.map((f) => readFile(path.join(dir, f), 'utf8')));
    for (const text of texts) {
      for (const secret of [SERVICE_TOKEN, FRESH_TOKEN, REVIEW_PASS, FIXTURE_TOKEN, 'Body A', target.pages[0].bodySha256, A.uuid]) assert.ok(!text.includes(secret), 'no secret, content, digest or ID in a report');
    }
    const update = JSON.parse(texts[0]);
    assert.equal(update.schema, 'foliwake-timings/1');
    assert.equal(update.command, 'integration.update-preview');
    const paths = update.phases.map((p) => p.path);
    for (const p of ['freshness.before', 'sync', 'freshness.after', 'binding.snapshot', 'preview', 'preview/content.open', 'preview/content.guards', 'preview/publisher.open', 'preview/publisher.preview', 'preview/publisher.preview/content.prepare', 'preview/publisher.preview/cas', 'target.finish']) {
      assert.ok(paths.includes(`integration.update-preview/${p}`), `phase ${p}`);
    }
    assert.ok(update.totals['store.requests'] > 0);
    const publish = JSON.parse(texts[2]);
    for (const p of ['review.live-verdict', 'review.gate', 'publish', 'refresh.settle']) assert.ok(publish.phases.some((x) => x.path === `integration.publish-reviewed/${p}`), `phase ${p}`);
  });

  test('an unwritable timings directory is a warning only: the command still succeeds', async () => {
    process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR = path.join(dir, 'missing', 'nested');
    await h.save(A.uuid, { title: 'Article A timings' });
    const upd = await h.update([A]);
    delete process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR;
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
  });
});
