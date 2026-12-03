// The admin's preview/publish queue
// is bounded per site (429), every job has a deadline, and job messages never
// carry raw exception text (absolute paths, store errors). Unit level: the
// engine call is replaced through the `contentOperation` seam.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ApiError } from '../../dist/admin/errors.js';
import { MAX_QUEUED_PER_SITE, Operations, describeError } from '../../dist/admin/operations.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { withoutPaths } from '../../dist/shared/without-paths.js';
import { PublishError } from '../../dist/publish/errors.js';

const SITE = {
  id: 's',
  codeRoot: path.join(os.homedir(), 'sites', 'demo'),
  stateDir: path.join(os.homedir(), 'sites', 'demo', '.foliwake'),
  contentRoot: path.join(os.homedir(), 'sites', 'demo', 'content'),
  store: { bucket: 'demo-bucket', endpoint: 'http://127.0.0.1:9' },
  cache: {},
  sources: [],
};
const EXPECT = { preview: `sr_${'a'.repeat(32)}` };
const committed = { result: { operationId: 'op', kind: 'content_publish', state: 'committed', generation: 2, siteRelease: `sr_${'b'.repeat(32)}` }, inputs: {}, warnings: [] };

function operations(contentOperation, extra = {}) {
  return new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation, ...extra });
}
const settled = (job, ms = 5000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => (job.state !== 'running' ? resolve(job) : Date.now() - started > ms ? reject(new Error(`job still running: ${JSON.stringify(job)}`)) : setTimeout(poll, 10));
    poll();
  });

test(`at most ${MAX_QUEUED_PER_SITE} previews/publications of a site wait or run; the next request is 429 and starts nothing`, async () => {
  const releases = [];
  let calls = 0;
  const ops = operations(async () => {
    calls += 1;
    await new Promise((resolve) => releases.push(resolve));
    return committed;
  });
  const jobs = [];
  for (let i = 0; i < MAX_QUEUED_PER_SITE; i += 1) jobs.push(ops.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
  assert.throws(() => ops.startPublish(SITE, { pages: ['p'], expect: EXPECT }), (e) => e instanceof ApiError && e.status === 429 && e.code === 'TOO_MANY_OPERATIONS');
  assert.throws(() => ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null }), (e) => e instanceof ApiError && e.status === 429);
  assert.equal(ops.list('s').length, MAX_QUEUED_PER_SITE, 'the refused requests created no job');
  // Another site is not affected.
  const other = ops.startPublish({ ...SITE, id: 'other' }, { pages: ['p'], expect: EXPECT });
  while (releases.length || jobs.some((j) => j.state === 'running') || other.state === 'running') {
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(calls, MAX_QUEUED_PER_SITE + 1);
  assert.ok(jobs.every((j) => j.state === 'succeeded'));
  // Room again.
  const again = ops.startPublish(SITE, { pages: ['p'], expect: EXPECT });
  releases.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  releases.shift()?.();
  assert.equal((await settled(again)).state, 'succeeded');
});

// The deadline test runs on an injected clock (node:test mock timers
// for Date and setTimeout). It used to use the real clock: two jobs queued in the
// same tick have (almost) the same deadline, so whether the second one was
// dropped or started when the first passed its deadline depended on whether the
// first one's deadline timer fired before or after Date.now() reached the second
// one's deadline — a coin flip under load (libuv timers run on the cached loop
// clock, Date.now() on the wall clock). The product rule itself is unchanged:
// a job is dropped only when its OWN deadline has passed when its turn comes.
test('deadline: a job that has not started by its deadline is dropped without running; a running one is reported, then gets its real outcome', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  // Lets every promise continuation run (setImmediate is not mocked).
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const finish = [];
  let calls = 0;
  const ops = operations(
    async () => {
      calls += 1;
      await new Promise((resolve) => finish.push(resolve));
      return committed;
    },
    { operationTimeoutMs: 150 },
  );
  const first = ops.startPublish(SITE, { pages: ['p'], expect: EXPECT }); // deadline t0 + 150
  const second = ops.startPublish(SITE, { pages: ['q'], expect: EXPECT }); // queued at t0: deadline t0 + 150
  t.mock.timers.tick(50);
  const third = ops.startPublish(SITE, { pages: ['r'], expect: EXPECT }); // queued at t0 + 50: deadline t0 + 200
  await flush();
  assert.equal(calls, 1, 'one operation of the site runs at a time');
  assert.equal(first.code, null);

  t.mock.timers.tick(99); // t0 + 149: nobody's deadline yet
  await flush();
  assert.equal(first.code, null);
  assert.equal(second.state, 'running', 'still waiting');

  t.mock.timers.tick(1); // t0 + 150: the deadline of the first two
  await flush();
  assert.equal(first.state, 'running');
  assert.equal(first.code, 'OPERATION_DEADLINE');
  assert.match(first.message, /Still running after .* cannot be stopped safely/);
  assert.equal(second.state, 'failed', 'its own deadline passed before its turn: dropped');
  assert.equal(second.code, 'OPERATION_DEADLINE');
  assert.match(second.message, /Not started within .* Nothing was changed/);
  assert.deepEqual(second.steps.map((s) => [s.state, s.code]), [['skipped', 'OPERATION_DEADLINE']]);
  assert.equal(third.state, 'running', 'its deadline is later: it starts');
  assert.equal(calls, 2, 'the dropped job never ran; the third one did');
  assert.equal(third.code, null);

  t.mock.timers.tick(50); // t0 + 200: the third one's deadline, still running
  await flush();
  assert.equal(third.code, 'OPERATION_DEADLINE');
  assert.match(third.message, /Still running after/);

  finish[0]();
  finish[1]();
  await flush();
  assert.equal(first.state, 'succeeded', 'the real outcome replaces the deadline report');
  assert.equal(first.code, null);
  assert.equal(third.state, 'succeeded');
  assert.equal(third.code, null);
  assert.equal(calls, 2);
});

test('job messages: engine refusals keep their text without local paths; anything else is generic (details in the server log)', async () => {
  // describeError's details go to the admin log category (src/observability/admin.ts): capture its lines.
  const logged = [];
  configureLogging({ format: 'text', write: (line) => logged.push(line) });
  try {
    const raw = operations(async () => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${SITE.stateDir}/sources/docs/selected.json'`), { code: 'ENOENT' });
    });
    const failed = await settled(raw.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
    assert.equal(failed.code, 'OPERATION_FAILED');
    assert.match(failed.message, /failed unexpectedly[\s\S]*admin server log/);
    assert.doesNotMatch(JSON.stringify(failed), /ENOENT|\/sites\/demo|selected\.json/);
    assert.ok(logged.some((line) => line.includes('ENOENT')), 'the details went to the server log');

    const engine = operations(async () => {
      throw new PublishError('PUBLISH_PREVIEW_CHANGED', `Page "p" differs (read from ${SITE.codeRoot}/content/p.md and /private/var/folders/x/T/foliwake-pin-123/p.md). Review the preview again.`); // oss-scan: allow path-redaction test input
    });
    const refused = await settled(engine.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(refused.message, /Page "p" differs .*<site>\/content\/p\.md.*<path>\/p\.md.*Review the preview again/);
    assert.doesNotMatch(refused.message, /\/private\/var|\/sites\/demo/);

    const store = operations(async () => ({ result: { operationId: 'op', kind: 'content_publish', state: 'failed', code: 'PUBLISH_STORE_FAILED', message: 'Store failure before the CAS: connect ECONNREFUSED 127.0.0.1:8333 (http://127.0.0.1:8333/bucket/blobs/x)' }, inputs: {}, warnings: [] }));
    const storeFailed = await settled(store.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
    assert.equal(storeFailed.code, 'PUBLISH_STORE_FAILED');
    assert.doesNotMatch(JSON.stringify(storeFailed), /ECONNREFUSED|8333/);
    assert.match(storeFailed.message, /bucket failed before the commit; nothing public changed/);
  } finally {
    configureLogging();
  }
});

test('withoutPaths keeps page paths and URLs; describeError maps only engine-coded errors', () => {
  assert.equal(withoutPaths('Path /docs/a is owned by live page "x" (https://example.com/a/b)'), 'Path /docs/a is owned by live page "x" (https://example.com/a/b)');
  assert.equal(withoutPaths(`at ${os.tmpdir()}/foliwake-x/file.md`), 'at <tmp>/foliwake-x/file.md');
  assert.equal(describeError(new TypeError('Cannot read properties of undefined'), { id: 'j', site: 's', kind: 'preview' }).code, 'OPERATION_FAILED');
});
