// Opt-in phase timings (src/observability/timings.ts): inactive by default, nesting
// and aggregation, inclusive counters, name sanitizing (the redaction
// guarantee), the report on failure, and the publisher's phases on a memory
// store. The connector-level redaction check is in
// test/plugins/drupal/timings.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { SAFE_NAME, count, formatTimings, phase, phaseSync, startPhase, timingsActive, timingsRequested, withTimings } from '../../dist/observability/timings.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, setup } from '../publish/helpers.js';

after(cleanupAll);

const run = async (fn, command = 'sync') => {
  let report = null;
  const value = await withTimings(command, fn, (r) => {
    report = r;
  });
  return { value, report };
};
const byPath = (report) => new Map(report.phases.map((p) => [p.path, p]));

test('without a recorder: phase() only calls the function, count() does nothing', async () => {
  assert.equal(timingsActive(), false);
  assert.equal(await phase('a', async () => 42), 42);
  assert.equal(phaseSync('b', () => 7), 7);
  count('x', 3); // no recorder: ignored, never throws
  startPhase('c')();
  await assert.rejects(phase('a', async () => {
    throw new Error('boom');
  }), /boom/);
});

test('nesting, aggregation and inclusive counters', async () => {
  const { value, report } = await run(async () => {
    assert.equal(timingsActive(), true);
    await phase('acquire', async () => {
      for (let i = 0; i < 3; i++) {
        await phase('read.page', async () => {
          count('http.requests');
          count('http.bytes.down', 100);
          await phase('plugin', async () => count('http.requests'));
        });
      }
      phaseSync('engine.check', () => count('checks'));
    });
    count('root.counter', 2);
    return 'done';
  });
  assert.equal(value, 'done');
  assert.equal(report.schema, 'foliwake-timings/1');
  assert.equal(report.command, 'sync');
  assert.ok(report.totalMs >= 0 && report.cpuMs.user >= 0);
  assert.deepEqual(report.phases.map((p) => p.path), ['sync', 'sync/acquire', 'sync/acquire/read.page', 'sync/acquire/read.page/plugin', 'sync/acquire/engine.check']);
  const phases = byPath(report);
  assert.equal(phases.get('sync/acquire/read.page').count, 3);
  assert.equal(phases.get('sync/acquire/read.page/plugin').count, 3);
  assert.deepEqual(phases.get('sync/acquire/read.page').counters, { 'http.bytes.down': 300, 'http.requests': 6 }, 'inclusive of the plugin child');
  assert.deepEqual(phases.get('sync/acquire/read.page/plugin').counters, { 'http.requests': 3 });
  assert.deepEqual(report.totals, { checks: 1, 'http.bytes.down': 300, 'http.requests': 6, 'root.counter': 2 });
  for (const p of report.phases) {
    assert.ok(p.totalMs >= 0 && p.selfMs >= 0 && p.maxMs >= 0 && p.maxMs <= p.totalMs + 0.1, p.path);
  }
  assert.match(formatTimings(report), /^Timings of sync: [\d.]+ ms wall/);
});

test('startPhase: a leaf phase whose inner work stays on the current phase', async () => {
  const { report } = await run(async () => {
    await phase('acquire', async () => {
      const end = startPhase('engine.items');
      count('inside');
      await phase('nested', async () => {});
      end();
      startPhase('never-ended'); // not recorded
    });
  });
  assert.deepEqual(report.phases.map((p) => p.path), ['sync', 'sync/acquire', 'sync/acquire/engine.items', 'sync/acquire/nested']);
  const phases = byPath(report);
  assert.equal(phases.get('sync/acquire/engine.items').count, 1);
  assert.deepEqual(phases.get('sync/acquire/engine.items').counters, {});
  assert.deepEqual(phases.get('sync/acquire').counters, { inside: 1 });
});

test('names outside the safe vocabulary become "invalid"; non-numeric counts are dropped', async () => {
  const secret = 'Basic dXNlcjpwYXNzd29yZA==';
  const { report } = await run(async () => {
    await phase('https://user:pass@example.com/path?token=abc', async () => count(secret, 5));
    await phase(`read.page ${secret}`, async () => count('ok', Number.NaN));
    count('ok', '12');
  });
  const text = JSON.stringify(report);
  for (const leak of ['example.com', 'user:pass', 'token', 'dXNlcjpwYXNzd29yZA', 'Basic', '"ok"']) assert.ok(!text.includes(leak), leak);
  assert.deepEqual(report.phases.map((p) => p.path), ['sync', 'sync/invalid']);
  assert.deepEqual(report.totals, { invalid: 5 });
  assert.ok(SAFE_NAME.test('store.requests.putcreateonly'));
  assert.ok(!SAFE_NAME.test('Store'));
  assert.ok(!SAFE_NAME.test('a/b'));
});

test('the report is delivered when the command throws', async () => {
  let report = null;
  await assert.rejects(
    withTimings('publish', async () => phase('cas', async () => {
      throw new Error('store down');
    }), (r) => {
      report = r;
    }),
    /store down/,
  );
  assert.deepEqual(report.phases.map((p) => p.path), ['publish', 'publish/cas']);
  assert.equal(report.phases[1].count, 1);
});

test('a failing report sink never replaces a successful result: the value is returned and the failure goes to onReportError', async () => {
  let completed = false;
  const failures = [];
  const sinkError = Object.assign(new Error("ENOENT: no such file or directory, open '/missing/report.json'"), { code: 'ENOENT' });
  const value = await withTimings(
    'publish',
    async () => {
      completed = true;
      return { state: 'done' };
    },
    async () => {
      throw sinkError;
    },
    (error) => failures.push(error),
  );
  assert.equal(completed, true);
  assert.deepEqual(value, { state: 'done' });
  assert.deepEqual(failures, [sinkError]);
});

test('a failing report sink never replaces the operation error: the original error surfaces', async () => {
  const failures = [];
  await assert.rejects(
    withTimings(
      'publish',
      async () => {
        throw new Error('original operation failure');
      },
      () => {
        throw new Error('timing sink failure');
      },
      (error) => failures.push(error.message),
    ),
    /original operation failure/,
  );
  assert.deepEqual(failures, ['timing sink failure']);
});

test('the default report-failure handler warns on stderr with the error code only, and a throwing handler is ignored', async () => {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const value = await withTimings('sync', async () => 'ok', async () => {
      throw Object.assign(new Error("EACCES: permission denied, open '/secret-dir/token-abc/report.json'"), { code: 'EACCES' });
    });
    assert.equal(value, 'ok');
  } finally {
    process.stderr.write = original;
  }
  assert.equal(written.length, 1, written.join(''));
  assert.match(written[0], /^Warning: the timing report could not be written \(EACCES\);/);
  assert.ok(!written[0].includes('secret-dir') && !written[0].includes('token-abc'), written[0]);

  assert.equal(
    await withTimings('sync', async () => 7, () => {
      throw new Error('sink');
    }, () => {
      throw new Error('handler');
    }),
    7,
  );
});

test('FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE request timings; anything else does not', () => {
  assert.equal(timingsRequested({}), false);
  assert.equal(timingsRequested({ FOLIWAKE_TIMINGS: '0' }), false);
  assert.equal(timingsRequested({ FOLIWAKE_TIMINGS: '1' }), true);
  assert.equal(timingsRequested({ FOLIWAKE_TIMINGS_FILE: '/tmp/x.json' }), true);
});

test('publisher phases: preview and publish on a memory store (uploads created vs reused, media variants)', async () => {
  const { publisher } = await setup({ store: createMemoryStore() });
  const preview = await run(() => publisher.preview({ pages: ['home'], requestedBy: 'test' }), 'preview');
  assert.equal(preview.value.state, 'done');
  const p = byPath(preview.report);
  for (const path of ['preview/live.read', 'preview/preview-base.read', 'preview/content.prepare', 'preview/content.prepare/content.copy', 'preview/content.prepare/content.render', 'preview/content.prepare/content.render/media.variants', 'preview/content.prepare/entries.prepare', 'preview/upload.copy-live', 'preview/upload.content', 'preview/records', 'preview/provenance', 'preview/recheck-reviewed', 'preview/cas', 'preview/commit']) {
    assert.ok(p.has(path), `${path} in ${[...p.keys()].join(', ')}`);
  }
  assert.ok(p.get('preview/content.prepare/content.render/media.variants').counters['media.variants.encoded'] >= 2);
  assert.ok(p.get('preview/upload.content').counters['upload.created'] >= 3, 'body blob + two variants');

  const published = await run(() => publisher.publish({ pages: ['home'], requestedBy: 'test' }), 'publish');
  assert.equal(published.value.state, 'committed');
  const q = byPath(published.report);
  // The body is new on live; the two variants are already stored at their shared keys (no-copy): skipped by size.
  const publishUpload = q.get('publish/upload.content').counters;
  assert.equal(publishUpload['upload.created'], 1, 'the body blob');
  assert.equal(publishUpload['upload.head-skipped'], 2, 'two variants, not sent again');
  assert.ok(publishUpload['upload.head-skipped.bytes'] > 0);
  assert.equal(q.get('publish').counters['pages.changing'], 1);
  // The test purger (recording) acknowledges the immediate purge inside the commit.
  assert.equal(q.get('publish/commit/cache.purge.immediate').count, 1);
  assert.ok(!q.has('publish/commit/cache.purge.final'), 'the final purge is delayed (not part of the commit)');

  // A second preview of the same page reuses every immutable object: read first, or skipped by size.
  const again = await run(() => publisher.preview({ pages: ['home'], requestedBy: 'test' }), 'preview');
  const r = byPath(again.report);
  const againUpload = r.get('preview/upload.content').counters;
  assert.equal(againUpload['upload.created'] ?? 0, 0);
  assert.ok(againUpload['upload.reused'] >= 1, 'the body and Markdown, read first');
  assert.equal(againUpload['upload.head-skipped'], 2, 'the two variants, by size');
});
