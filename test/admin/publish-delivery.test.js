// W3 (speed work package 2026-10-24): a dashboard publication shows its commit at once —
// "Published — cache refresh pending" with the committed release — and "Cache refresh complete"
// only after its own final cache refresh was acknowledged. The job keeps running until then
// (or until the bounded wait ends); the refresh itself is the publisher's durable one. A refresh
// that is still pending never turns the job into a failure. The live release's refresh is also
// read from the state database (after a reload or an admin restart).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { Operations } from '../../dist/admin/operations.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { liveDelivery } from '../../dist/admin/release-delivery.js';
import { settleCommitted } from '../../dist/operations/content-operation.js';
import { cleanupAll, dbIn, questionsPage, setup, writeContent } from '../publish/helpers.js';

after(cleanupAll);

const SETTLE_MS = 400;
const SITE = {
  id: 's',
  codeRoot: path.join(os.homedir(), 'sites', 'demo'),
  stateDir: path.join(os.homedir(), 'sites', 'demo', '.foliwake'),
  contentRoot: path.join(os.homedir(), 'sites', 'demo', 'content'),
  store: { bucket: 'demo-bucket', endpoint: 'http://127.0.0.1:9' },
  cache: {},
  sources: [],
  settleDelayMs: SETTLE_MS,
};
const EXPECT = { preview: `sr_${'a'.repeat(32)}` };
const operations = (contentOperation) => new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation });
const until = async (predicate, what, ms = 10000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error(`still not true: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

function purgerOf(fail = () => false) {
  const calls = [];
  return {
    calls,
    async purge(request) {
      calls.push(request);
      if (fail(request)) throw new Error('CDN 503 from http://127.0.0.1:6081/');
    },
  };
}

// The publisher's progress goes to the running request's onProgress (as openPublisher wires it).
const progress = { current: null };
const withProgress = (options) => setup({ ...options, onProgress: (event) => progress.current?.(event) });

/** The post-commit part of runContentOperation (src/operations/content-operation.ts) on a real publisher. */
const engine = (publisher, ws, timeoutMs = SETTLE_MS + 5000) => {
  let n = 0;
  return async (_site, request) => {
    n += 1;
    progress.current = request.onProgress ?? null;
    await writeContent(ws, 'questions.md', questionsPage(`w3-${n}-${Date.now()}`));
    const result = await publisher.publish({ pages: request.pages, requestedBy: 'admin' });
    request.onCommitted?.(result);
    if (result.state !== 'committed' || !request.wait) return { result, inputs: {}, warnings: [], refresh: null };
    const settled = await settleCommitted(publisher, result, timeoutMs);
    return { result: settled.result, inputs: {}, warnings: [], refresh: settled.refresh };
  };
};

test('the commit is shown at once (pending, with the release) while the job runs; "complete" only after the final acknowledgement', async () => {
  const purger = purgerOf();
  const { ws, publisher } = await withProgress({ purger, settleDelayMs: SETTLE_MS });
  purger.calls.length = 0; // the init's purge
  try {
    const job = operations(engine(publisher, ws)).startPublish(SITE, { pages: ['questions'], expect: EXPECT });
    assert.equal(job.delivery, null, 'nothing is claimed before the commit');
    await until(() => job.delivery?.siteRelease, 'committed release reported');
    // Committed: live changed, the job still runs (its own final refresh is due later).
    assert.equal(job.state, 'running');
    assert.equal(job.delivery.state, 'pending');
    assert.match(job.delivery.siteRelease, /^sr_[0-9a-f]{32}$/);
    assert.equal(typeof job.delivery.generation, 'number');
    assert.equal(Date.parse(job.delivery.finalAfter) - Date.parse(job.delivery.committedAt), SETTLE_MS);
    assert.equal(job.delivery.completedAt, null);
    assert.match(job.message, /^Published → release \d+ \(sr_[0-9a-f]{32}\); cache refresh pending\. Visitors may briefly see the previous version\.$/);
    assert.deepEqual(purger.calls.map((c) => c.phase), ['immediate'], 'only the immediate purge so far');
    const { live } = await publisher.status();
    assert.equal(live.site_release, job.delivery.siteRelease, 'the reported release is the live one');
    // The reported times are the publisher's own (not the moment the admin received the event): the final
    // refresh is queued with exactly the reported due time, so "complete" can never precede "finalAfter".
    const final = publisher.invalidations(live.operation).find((r) => r.phase === 'final');
    assert.equal(Date.parse(job.delivery.finalAfter), final.due_at, 'finalAfter is the queued final refresh due time');

    await until(() => job.state !== 'running', 'job ends');
    assert.equal(job.state, 'succeeded');
    assert.equal(job.delivery.state, 'complete');
    assert.ok(Date.parse(job.delivery.completedAt) >= Date.parse(job.delivery.finalAfter), 'never before the settle delay');
    assert.deepEqual(purger.calls.map((c) => c.phase), ['immediate', 'final']);
    assert.equal(job.result.refresh, 'done');
    assert.match(job.message, /Cache refresh complete\.$/);
  } finally {
    publisher.close();
  }
});

test('a failing purge: published, refresh still pending with its reason after the bounded wait — never failed, never "complete"', async () => {
  const purger = purgerOf(() => true);
  const { ws, publisher } = await withProgress({ purger, settleDelayMs: SETTLE_MS });
  try {
    const job = operations(engine(publisher, ws, SETTLE_MS + 600)).startPublish(SITE, { pages: ['questions'], expect: EXPECT });
    await until(() => job.delivery?.siteRelease, 'committed');
    assert.equal(job.delivery.state, 'pending');
    await until(() => job.state !== 'running', 'job ends');
    assert.equal(job.state, 'succeeded');
    assert.equal(job.code, null);
    assert.equal(job.delivery.state, 'pending');
    assert.equal(job.delivery.completedAt, null);
    assert.match(job.delivery.reason, /cache purge failed .*CDN 503/);
    assert.equal(job.result.state, 'committed');
    assert.match(job.message, /CDN cache refresh is pending; visitors may still see the previous version/);
    // The refresh stays recorded (durable) for recovery.
    const { live } = await publisher.status();
    assert.ok(publisher.invalidations(live.operation).some((r) => r.phase === 'final' && r.state === 'pending'));
  } finally {
    publisher.close();
  }
});

test('no cache configured: not_required; a noop publication reports no delivery; previews never get one', async () => {
  const { ws, publisher } = await withProgress({ purger: null, settleDelayMs: SETTLE_MS });
  try {
    const ops = operations(engine(publisher, ws));
    const job = ops.startPublish(SITE, { pages: ['questions'], expect: EXPECT });
    await until(() => job.state !== 'running', 'job ends');
    assert.equal(job.state, 'succeeded');
    assert.equal(job.delivery.state, 'not_required');

    const noop = operations(async (_site, request) => ({ result: await publisher.publish({ pages: request.pages, requestedBy: 'admin' }), inputs: {}, warnings: [], refresh: null }));
    const again = noop.startPublish(SITE, { pages: ['questions'], expect: EXPECT });
    await until(() => again.state !== 'running', 'noop ends');
    assert.equal(again.result.state, 'noop');
    assert.equal(again.delivery, null, 'nothing was committed: no delivery is claimed');

    const preview = operations(async (_site, request) => {
      request.onProgress?.({ operationId: 'op', kind: 'preview', stage: 'committed', pages: [] });
      return { result: { operationId: 'op', kind: 'preview', state: 'done', generation: 3, siteRelease: `sr_${'e'.repeat(32)}` }, inputs: {}, warnings: [], refresh: null };
    });
    const pv = preview.startPreview(SITE, { pages: null, syncFirst: [], registry: null });
    await until(() => pv.state !== 'running', 'preview ends');
    assert.equal(pv.delivery, null);
  } finally {
    publisher.close();
  }
});

test('a throw after the commit: published, refresh pending with a reason (not failed)', async () => {
  const ops = operations(async (_site, request) => {
    request.onProgress?.({ operationId: 'op', kind: 'content_publish', stage: 'committed', pages: request.pages });
    throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  });
  // Silences the admin log's line about the unexpected error (src/observability/admin.ts).
  configureLogging({ write: () => {} });
  try {
    const job = ops.startPublish(SITE, { pages: ['p'], expect: EXPECT });
    await until(() => job.state !== 'running', 'job ends');
    assert.equal(job.state, 'succeeded');
    assert.equal(job.delivery.state, 'pending');
    assert.match(job.delivery.reason, /could not be read/);
  } finally {
    configureLogging();
  }
});

test('liveDelivery (state database, read-only): pending with the last purge error → complete after recovery; unknown operation; no cache', async () => {
  let failing = true;
  const purger = purgerOf(() => failing);
  const { ws, publisher } = await setup({ purger, settleDelayMs: 50 });
  try {
    await writeContent(ws, 'questions.md', questionsPage('ld-1'));
    const result = await publisher.publish({ pages: ['questions'] });
    assert.equal(result.state, 'committed');
    const pending = await liveDelivery(dbIn(ws), result.operationId, SITE);
    assert.equal(pending.state, 'pending');
    assert.equal(pending.operation, result.operationId);
    assert.equal(pending.pending, 2);
    assert.match(pending.lastError, /CDN 503/);
    assert.ok(pending.finalDueAt);
    failing = false;
    // The existing recovery path finishes it (what `foliwake operation recover --wait` runs).
    await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
    const complete = await liveDelivery(dbIn(ws), result.operationId, SITE);
    assert.deepEqual([complete.state, complete.pending, complete.lastError, complete.pendingAll], ['complete', 0, null, 0]);
    assert.equal((await liveDelivery(dbIn(ws), 'op_unknown', SITE)).state, 'unknown');
    assert.equal((await liveDelivery(dbIn(ws), null, SITE)).state, 'unknown');
  } finally {
    publisher.close();
  }
  // A lost state database: the live release is not in it, until a recovery refreshed the whole cache for it.
  const cold = await setup({ purger: purgerOf(), settleDelayMs: 50 });
  try {
    const { site_release: release, operation } = (await cold.publisher.status()).live;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbIn(cold.ws));
    db.exec('DELETE FROM invalidations; DELETE FROM operations;');
    db.close();
    const stateOf = async (of) => (await liveDelivery(dbIn(cold.ws), operation, SITE, of)).state;
    const edit = (sql) => {
      const open = new DatabaseSync(dbIn(cold.ws));
      open.exec(sql);
      open.close();
    };
    assert.equal(await stateOf(release), 'unknown');
    await cold.publisher.recover();
    assert.equal(await stateOf(release), 'pending', 'its final refresh waits');
    await cold.publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
    assert.equal(await stateOf(release), 'complete');
    assert.equal(await stateOf(`sr_${'f'.repeat(32)}`), 'unknown', 'not for another release');

    // What an older version recorded: pages alone, acknowledged. Indexes and cached 404s were not in it.
    edit("UPDATE invalidations SET state = 'skipped' WHERE phase = 'final'");
    assert.equal(await stateOf(release), 'unknown', 'nobody acknowledged the last phase');
    edit("UPDATE invalidations SET state = 'acked', all_mutable = 0");
    edit("UPDATE operations SET intent = json_remove(intent, '$.invalidation.all_mutable')");
    assert.equal(await stateOf(release), 'unknown', 'a purge of pages alone is not enough');
    await cold.publisher.recover();
    await cold.publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
    assert.equal(await stateOf(release), 'complete', 'the next recovery sends the whole purge');
  } finally {
    cold.publisher.close();
  }
  const bare = await setup({ purger: null, settleDelayMs: 50 });
  try {
    await writeContent(bare.ws, 'questions.md', questionsPage('ld-2'));
    const result = await bare.publisher.publish({ pages: ['questions'] });
    assert.equal((await liveDelivery(dbIn(bare.ws), result.operationId, SITE)).state, 'not_required');
  } finally {
    bare.publisher.close();
  }
});
