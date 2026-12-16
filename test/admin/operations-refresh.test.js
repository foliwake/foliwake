// review 2 (P2-A, P3-B): once a publication commits, its result is
// final. The post-commit cache refresh waits only for the operation's own
// purges, bounded in time; a failing purger, a held lease or a busy database
// is reported as "cache refresh pending", never as a failure or as "nothing
// changed", and the job (and its queue slot) is released.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { MAX_QUEUED_PER_SITE, Operations } from '../../dist/admin/operations.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { withoutPaths } from '../../dist/shared/without-paths.js';
import { settleCommitted } from '../../dist/operations/content-operation.js';
import { refreshPendingMessage } from '../../dist/operations/refresh-message.js';
import { StateLockedError, createStateLock } from '../../dist/shared/state-lock.js';
import { cleanupAll, dbIn, questionsPage, setup, writeContent } from '../publish/helpers.js';

after(cleanupAll);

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
const NOTHING_CHANGED = /nothing was changed|nothing was published|nothing public changed/i;

const operations = (contentOperation) => new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation });
const settled = (job, ms = 10000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => (job.state !== 'running' ? resolve(job) : Date.now() - started > ms ? reject(new Error(`job still running: ${JSON.stringify(job)}`)) : setTimeout(poll, 10));
    poll();
  });

/** A purger that fails for the URLs in `failing` (CDN down for them). */
function selectivePurger(failing) {
  const calls = [];
  return {
    calls,
    async purge(request) {
      calls.push(request);
      if (request.allHtml || request.urls.some((u) => failing.has(u))) throw new Error('CDN 503 from http://127.0.0.1:6081/');
    },
  };
}

test('settleInvalidation: a failing purger → bounded, reported as pending with the reason; the publication stays committed', async () => {
  const purger = selectivePurger(new Set());
  const { ws, publisher } = await setup({ purger });
  try {
    await publisher.publish({ pages: ['home', 'questions'] });
    purger.calls.length = 0;
    // Another operation left a pending refresh behind (e.g. a CLI publish without --wait while the CDN failed).
    await writeContent(ws, 'questions.md', questionsPage('x'));
    const failing = selectivePurger(new Set(['/questions']));
    purger.purge = failing.purge;
    const stuck = await publisher.publish({ pages: ['questions'] });
    assert.equal(stuck.state, 'committed');
    const started = Date.now();
    const own = await publisher.settleInvalidation(stuck.operationId, { timeoutMs: 400 });
    assert.ok(Date.now() - started < 3000, 'bounded');
    assert.equal(own.state, 'invalidation_pending');
    assert.ok(own.pending > 0);
    assert.match(own.reason, /cache purge failed .*CDN 503/);
    // The old global wait would never return here (the probe of the review); the per-operation one does.
    const raced = await Promise.race([publisher.runInvalidations({ wait: false }).then(() => 'returned'), new Promise((r) => setTimeout(() => r('hung'), 3000))]);
    assert.equal(raced, 'returned');
  } finally {
    publisher.close();
  }
});

test("settleInvalidation waits only for its own operation: another operation's stuck refresh does not block it", async () => {
  const purger = selectivePurger(new Set());
  const { ws, publisher } = await setup({ purger });
  try {
    await publisher.publish({ pages: ['home', 'questions'] });
    const failing = selectivePurger(new Set(['/questions']));
    purger.purge = failing.purge;
    await writeContent(ws, 'questions.md', questionsPage('y'));
    const stuck = await publisher.publish({ pages: ['questions'] });
    assert.equal(stuck.state, 'committed');
    await writeContent(ws, 'index.md', '---\nid: home\npath: /\ntitle: Welcome\n---\n\n# Welcome again\n');
    const ok = await publisher.publish({ pages: ['home'] });
    assert.equal(ok.state, 'committed');
    const own = await publisher.settleInvalidation(ok.operationId, { timeoutMs: 5000 });
    assert.deepEqual(own, { state: 'done', pending: 0, reason: null });
    assert.ok(publisher.invalidations(stuck.operationId).some((row) => row.state === 'pending'), 'the other operation is still pending');
  } finally {
    publisher.close();
  }
});

test('settleInvalidation: a lease held by someone else → reported (bounded), not thrown', async () => {
  const purger = selectivePurger(new Set());
  const { ws, publisher } = await setup({ purger, lockWaitMs: 100, settleDelayMs: 50 });
  const db = new DatabaseSync(dbIn(ws));
  const holder = createStateLock(db, { label: 'other process' });
  let release;
  const held = holder.run('publish', () => new Promise((resolve) => (release = resolve)));
  try {
    await writeContent(ws, 'questions.md', questionsPage('z'));
    release();
    await held;
    const result = await publisher.publish({ pages: ['questions'] });
    assert.equal(result.state, 'committed');
    const again = holder.run('publish', () => new Promise((resolve) => (release = resolve)));
    const own = await publisher.settleInvalidation(result.operationId, { timeoutMs: 400 });
    assert.equal(own.pending > 0, true);
    assert.match(own.reason, /state database is in use by another operation/);
    release();
    await again;
    const later = await publisher.settleInvalidation(result.operationId, { timeoutMs: 5000 });
    assert.equal(later.state, 'done');
  } finally {
    holder.dispose();
    db.close();
    publisher.close();
  }
});

test('settleCommitted: a lock or busy error after the commit keeps the committed result and reports the refresh as pending', async () => {
  const result = { operationId: 'op', kind: 'content_publish', state: 'committed', generation: 7, siteRelease: `sr_${'c'.repeat(32)}` };
  const locked = await settleCommitted({ settleInvalidation: async () => { throw new StateLockedError({ owner: 'x', pid: 1, host: 'h', command: 'publish', acquired_at: new Date().toISOString(), proc_start: null }, 60000); } }, result, 100);
  assert.equal(locked.result.state, 'committed');
  assert.equal(locked.result.generation, 7);
  assert.equal(locked.refresh.state, 'pending');
  const busy = await settleCommitted({ settleInvalidation: async () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }); } }, result, 100);
  assert.equal(busy.result.state, 'committed');
  assert.match(busy.refresh.reason, /database is locked/);
  const done = await settleCommitted({ settleInvalidation: async () => ({ state: 'done', pending: 0, reason: null }) }, result, 100);
  assert.deepEqual([done.result.state, done.refresh.state], ['done', 'done']);
});

test('dashboard: a failing purger → the job finishes as published with "cache refresh pending"; the queue slot is freed', async () => {
  const purger = selectivePurger(new Set());
  const { ws, publisher } = await setup({ purger });
  try {
    await publisher.publish({ pages: ['home', 'questions'] });
    purger.purge = selectivePurger(new Set(['/questions'])).purge;
    let n = 0;
    // The post-commit part of runContentOperation, on a real publisher.
    const ops = operations(async (_site, request) => {
      n += 1;
      await writeContent(ws, 'questions.md', questionsPage(`v${n}`));
      const result = await publisher.publish({ pages: request.pages, requestedBy: 'admin' });
      const after = await settleCommitted(publisher, result, 300);
      return { result: after.result, inputs: {}, warnings: [], refresh: after.refresh };
    });
    const jobs = [];
    for (let i = 0; i < MAX_QUEUED_PER_SITE; i += 1) jobs.push(ops.startPublish(SITE, { pages: ['questions'], expect: EXPECT }));
    for (const job of jobs) {
      await settled(job);
      assert.equal(job.state, 'succeeded', job.message);
      assert.match(job.message, /^Release published \(release \d+, sr_[0-9a-f]{32}\); CDN cache refresh is pending; visitors may still see the previous version\. Reason: the cache purge failed .*CDN 503.*Run `foliwake operation recover --wait` to finish it\.$/);
      assert.doesNotMatch(job.message, NOTHING_CHANGED);
      assert.doesNotMatch(job.message, /127\.0\.0\.1:6081\/\S*\/|\/Users\//);
      assert.equal(job.result.state, 'committed');
      assert.ok(job.finishedAt);
    }
    // Every slot is free again: the next publication is admitted (no 429).
    const next = ops.startPublish(SITE, { pages: ['questions'], expect: EXPECT });
    assert.equal((await settled(next)).state, 'succeeded');
    assert.equal(ops.list('s').filter((j) => j.state === 'running').length, 0);
  } finally {
    publisher.close();
  }
});

test('dashboard: a lock/busy error thrown after the commit is reported as published, not "nothing changed"', async () => {
  const ops = operations(async (_site, request) => {
    request.onProgress?.({ operationId: 'op', kind: 'content_publish', stage: 'committed', pages: request.pages });
    throw new StateLockedError({ owner: 'x', pid: 1, host: 'h', command: 'cache refresh', acquired_at: new Date().toISOString(), proc_start: null }, 60000);
  });
  const job = await settled(ops.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
  assert.equal(job.state, 'succeeded');
  assert.match(job.message, /^Published \(committed; live changed\), but reading its result afterwards failed \(STATE_LOCKED/);
  assert.doesNotMatch(job.message, NOTHING_CHANGED);

  const unexpected = operations(async (_site, request) => {
    request.onProgress?.({ operationId: 'op', kind: 'content_publish', stage: 'committed', pages: request.pages });
    throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
  });
  // Silences the admin log's line about the unexpected error (src/observability/admin.ts).
  configureLogging({ write: () => {} });
  try {
    const busy = await settled(unexpected.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
    assert.equal(busy.state, 'succeeded');
    assert.doesNotMatch(busy.message, NOTHING_CHANGED);
  } finally {
    configureLogging();
  }

  // Before the commit the same error is still a failure that changed nothing.
  const before = operations(async () => {
    throw new StateLockedError({ owner: 'x', pid: 1, host: 'h', command: 'publish', acquired_at: new Date().toISOString(), proc_start: null }, 60000);
  });
  const refused = await settled(before.startPublish(SITE, { pages: ['p'], expect: EXPECT }));
  assert.equal(refused.state, 'failed');
});

test('withoutPaths scrubs every absolute filesystem path and file:// URL; keeps URLs, page paths and relative text', () => {
  const site = { codeRoot: '/srv/sites/acme', stateDir: '/srv/state/acme' };
  const cases = [
    ["ENOENT: no such file or directory, open '/srv/sites/acme/content/x.md'", 'ENOENT: no such file or directory, open'],
    ['cannot read /srv/sites/acme/content/x.md', 'cannot read <site>/content/x.md'],
    ['failed at /data/foliwake/state.sqlite', 'failed at <path>/state.sqlite'],
    ['cannot read file:///opt/foliwake/plugins/x.js', 'cannot read file://<path>/x.js'],
    ['path=/usr/local/lib/node_modules/foo/index.js', 'path=<path>/index.js'],
    ['socket /run/foliwake/admin.sock refused', 'socket <path>/admin.sock refused'],
    ['at /Users/someoneelse/repo/a.md:3', 'at <path>/a.md:3'], // oss-scan: allow path-redaction test input
    ['copy /private/var/folders/ab/T/foliwake-123/x → /Volumes/disk/y', 'copy <path>/x → <path>/y'], // oss-scan: allow path-redaction test input
    ['under /some/unknown/root/file.txt', 'under <path>/file.txt'],
    ['open C:\\Users\\me\\site\\a.md failed', 'open <path>/a.md failed'],
    ['git: https://user:ghp_secret@github.com/o/r.git failed', 'git: https://***@github.com/o/r.git failed'],
    // Kept: URLs, page paths, relative paths.
    ['Path /docs/a is owned by live page "x" (https://example.com/a/b)', 'Path /docs/a is owned by live page "x" (https://example.com/a/b)'],
    ['docs: a.md: path /guides/x is not owned by source "docs" (owns /docs/, /help/)', 'docs: a.md: path /guides/x is not owned by source "docs" (owns /docs/, /help/)'],
    ['see ./content/a.md and docs/b.md, //cdn.example.com/x.js', 'see ./content/a.md and docs/b.md, //cdn.example.com/x.js'],
    // A "page path" that is really a filesystem root is still scrubbed.
    ['path /etc/passwd', 'path <path>/passwd'],
  ];
  for (const [input, expected] of cases) assert.equal(withoutPaths(input, site), expected, input);
});

test('refreshPendingMessage: the wording matches what each operation changed; preview never mentions live', () => {
  const sr = `sr_${'d'.repeat(32)}`;
  const live = {
    publish: /^Release published \(release 4, sr_d+\); CDN cache refresh is pending; visitors may still see the previous version\. Reason: CDN 503\./,
    unpublish: /^Pages unpublished \(release 4, /,
    rollback: /^Earlier release published again \(rollback\) \(release 4, /,
    init: /^Site created \(release 4, /,
  };
  for (const [operation, pattern] of Object.entries(live)) {
    const text = refreshPendingMessage(operation, { generation: 4, siteRelease: sr, reason: 'CDN 503' });
    assert.match(text, pattern, operation);
    assert.match(text, /visitors may still see the previous version\. Reason: CDN 503\. Run `foliwake operation recover --wait` to finish it\.$/, operation);
    assert.doesNotMatch(text, /preview/i, operation);
  }
  const preview = refreshPendingMessage('preview', { generation: 4, siteRelease: sr, reason: 'CDN 503' });
  assert.equal(preview, `Preview updated (refs/preview.json → release 4, ${sr}); the cache refresh for preview is pending. Reason: CDN 503. Run \`foliwake operation recover --wait\` to finish it.`);
  assert.doesNotMatch(preview, /\blive\b|visitors|published/i);
});

test('dashboard: a preview job never reports a live change', async () => {
  const ops = operations(async () => ({ result: { operationId: 'op', kind: 'content_preview', state: 'done', generation: 3, siteRelease: `sr_${'e'.repeat(32)}` }, inputs: {}, warnings: [], refresh: null }));
  const job = await settled(ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null }));
  assert.equal(job.state, 'succeeded');
  assert.match(job.message, /^Preview updated → release 3 .*Live is unchanged/);
  assert.doesNotMatch(job.message, /published|visitors|live (?:now|changed)/i);
  const pending = operations(async () => ({ result: { operationId: 'op', kind: 'content_preview', state: 'committed', generation: 3, siteRelease: `sr_${'e'.repeat(32)}` }, inputs: {}, warnings: [], refresh: { state: 'pending', reason: 'CDN 503' } }));
  const job2 = await settled(pending.startPreview(SITE, { pages: null, syncFirst: [], registry: null }));
  assert.match(job2.message, /^Preview updated \(refs\/preview\.json → release 3, sr_e+\); the cache refresh for preview is pending/);
  assert.doesNotMatch(job2.message, /\blive\b|visitors|published/i);
});

test('runInvalidations({ wait, timeoutMs }): a failing purger → returns within the bound, rows stay pending for the next attempt; a healthy purger → completes', async () => {
  const purger = selectivePurger(new Set());
  const { ws, publisher } = await setup({ purger });
  try {
    await publisher.publish({ pages: ['home', 'questions'] });
    purger.purge = selectivePurger(new Set(['/questions'])).purge;
    await writeContent(ws, 'questions.md', questionsPage('w'));
    const stuck = await publisher.publish({ pages: ['questions'] });
    assert.equal(stuck.state, 'committed');
    const started = Date.now();
    const run = await publisher.runInvalidations({ wait: true, timeoutMs: 500 });
    assert.ok(Date.now() - started < 4000, `bounded (${Date.now() - started} ms)`);
    assert.equal(run.timedOut, true);
    assert.ok(run.pending > 0);
    assert.match(run.reason, /cache purge failed .*CDN 503/);
    assert.ok(publisher.invalidations(stuck.operationId).some((row) => row.state === 'pending'), 'still recorded for the next attempt');
    assert.equal((await publisher.status()).pendingInvalidations, run.pending);

    purger.purge = async () => {}; // the CDN is back
    const healed = await publisher.runInvalidations({ wait: true, timeoutMs: 70000 });
    assert.deepEqual([healed.timedOut, healed.pending, healed.reason], [false, 0, null]);
    assert.equal((await publisher.status()).pendingInvalidations, 0);
  } finally {
    publisher.close();
  }
});
