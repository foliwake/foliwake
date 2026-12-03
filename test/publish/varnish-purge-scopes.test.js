// Varnish purger: a purge request with both scopes (all HTML and selected
// paths, e.g. a full rollback to a different code release that also changes
// pages) sends both — the all-HTML BAN first, then one path BAN per URL. The
// all-HTML BAN evicts only HTML objects, so skipping the path BANs would leave
// non-HTML responses at those paths cached. A failure of either scope throws,
// so the refresh row stays pending (no purge_log entry) and the whole request
// is retried; the audit records both scopes only once every BAN succeeded.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, fakeClock, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

const TOKEN = 'test-purge-token-0123456789';

/**
 * A fake Varnish BAN endpoint recording every request. `failWhen(call)`
 * returning true makes that request answer 503.
 */
function fakeVarnish({ failWhen = () => false } = {}) {
  const calls = [];
  const state = { failWhen };
  const purger = createVarnishPurger({
    endpoint: 'http://cache.test:8090',
    token: TOKEN,
    fetch: async (url, init) => {
      const headers = { ...init.headers };
      const call = { url, method: init.method, token: headers['X-Purge-Token'], path: headers['X-Ban-Path'] ?? null, allHtml: headers['X-Ban-All-Html'] === '1' };
      call.failed = Boolean(state.failWhen(call));
      calls.push(call);
      return new Response('', { status: call.failed ? 503 : 200 });
    },
  });
  return { purger, calls, state };
}

const scope = (c) => (c.allHtml ? 'all-html' : c.path);

test('both scopes are sent: the all-HTML BAN first, then each path, all with the site token', async () => {
  const cache = fakeVarnish();
  await cache.purger.purge({ urls: ['/questions', '/help'], allHtml: true });
  assert.deepEqual(cache.calls.map(scope), ['all-html', '/questions', '/help']);
  for (const c of cache.calls) {
    assert.equal(c.method, 'BAN');
    assert.equal(c.url, 'http://cache.test:8090/');
    assert.equal(c.token, TOKEN);
  }
  assert.ok(cache.calls.every((c) => !(c.allHtml && c.path !== null)), 'each BAN carries exactly one scope');
});

test('single scopes are unchanged: paths only, all HTML only, nothing', async () => {
  const paths = fakeVarnish();
  await paths.purger.purge({ urls: ['/a', '/b'], allHtml: false });
  assert.deepEqual(paths.calls.map(scope), ['/a', '/b']);
  const all = fakeVarnish();
  await all.purger.purge({ urls: [], allHtml: true });
  assert.deepEqual(all.calls.map(scope), ['all-html']);
  const none = fakeVarnish();
  await none.purger.purge({ urls: [], allHtml: false });
  assert.deepEqual(none.calls, []);
});

test('an invalid path is refused before any BAN is sent, also with allHtml', async () => {
  for (const bad of ['questions', '/a\r\nX-Ban-All-Html: 1', '/ok\n']) {
    const cache = fakeVarnish();
    await assert.rejects(cache.purger.purge({ urls: ['/fine', bad], allHtml: true }), /invalid purge path/);
    assert.deepEqual(cache.calls, [], `nothing sent for ${JSON.stringify(bad)}`);
  }
});

test('a failing all-HTML BAN throws and sends no path BAN; a failing path BAN throws after the all-HTML BAN', async () => {
  const allFails = fakeVarnish({ failWhen: (c) => c.allHtml });
  await assert.rejects(allFails.purger.purge({ urls: ['/questions'], allHtml: true }), /cache BAN answered 503/);
  assert.deepEqual(allFails.calls.map(scope), ['all-html']);

  const pathFails = fakeVarnish({ failWhen: (c) => c.path === '/questions' });
  await assert.rejects(pathFails.purger.purge({ urls: ['/questions', '/help'], allHtml: true }), /cache BAN answered 503/);
  assert.deepEqual(pathFails.calls.map(scope), ['all-html', '/questions'], 'stops at the first failure');
});

// A full rollback to a release with another code release that also changes a
// page records a refresh row with both scopes.
async function rollbackWithBothScopes(cache) {
  const clock = fakeClock();
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { purger: cache.purger, now: clock.now, settleDelayMs: 1000 });
  await publisher.init({});
  const before = await publisher.publish({ pages: ['home', 'questions', 'help'] });
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* scopes */\n`);
  const sha = commitCode(ws, 'scopes');
  const code = await publisher.prepareCode({ rev: sha, requestedBy: 'test' });
  assert.equal(code.state, 'done', JSON.stringify(code));
  const promoted = await publisher.promoteCode({ codeRelease: code.codeRelease, sourceRevision: sha, sequence: 1 });
  assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
  await writeContent(ws, 'questions.md', questionsPage('Changed after the promotion.'));
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['questions'] })).state));
  // Settle every earlier refresh, so only the rollback's rows remain.
  clock.advance(5000);
  await publisher.runInvalidations({ wait: true, timeoutMs: 1000 });
  cache.calls.length = 0;
  const rb = await publisher.rollback({ to: before.siteRelease, requestedBy: 'owner' });
  assert.equal(rb.state, 'committed', JSON.stringify(rb));
  const rows = publisher.invalidations(rb.operationId);
  assert.ok(rows.length === 2 && rows.every((r) => r.all_html === 1 && JSON.parse(r.urls).includes('/questions')), JSON.stringify(rows));
  return { publisher, clock, rb };
}

test('publisher: a refresh row with both scopes purges both, and the audit records both', async () => {
  const cache = fakeVarnish();
  const { publisher, clock, rb } = await rollbackWithBothScopes(cache);
  try {
    clock.advance(5000);
    await publisher.runInvalidations({ wait: true, timeoutMs: 1000 });
    const rows = publisher.invalidations(rb.operationId);
    assert.deepEqual(rows.map((r) => r.state), ['acked', 'acked']);
    const urls = JSON.parse(rows[0].urls);
    // Immediate and final purge: each sends the all-HTML BAN, then the path BANs.
    const one = ['all-html', ...urls];
    assert.deepEqual(cache.calls.map(scope), [...one, ...one]);
    const audit = publisher.purgeLog().filter((e) => e.operationId === rb.operationId);
    assert.deepEqual(audit.map((e) => [e.phase, e.allHtml, e.urls]), [['immediate', true, urls], ['final', true, urls]]);
  } finally {
    publisher.close();
  }
});

for (const failing of ['all-html', 'path']) {
  test(`publisher: a failing ${failing} BAN leaves the both-scope row pending and unaudited; the retry purges both scopes`, async () => {
    const cache = fakeVarnish();
    const { publisher, clock, rb } = await rollbackWithBothScopes(cache);
    try {
      // runInvalidations right after commit already ran the immediate purge
      // successfully; fail the final one.
      cache.calls.length = 0;
      cache.state.failWhen = failing === 'all-html' ? (c) => c.allHtml : (c) => c.path === '/questions';
      clock.advance(1000);
      await publisher.runInvalidations();
      const final = () => publisher.invalidations(rb.operationId).find((r) => r.phase === 'final');
      assert.ok(cache.calls.some((c) => c.failed), 'the failing BAN was attempted');
      assert.equal(final().state, 'pending', 'not acknowledged');
      assert.match(final().last_error, /cache BAN answered 503/);
      assert.equal(publisher.purgeLog().filter((e) => e.operationId === rb.operationId && e.phase === 'final').length, 0, 'no audit entry for the failed purge');
      assert.equal((await publisher.status()).pendingInvalidations > 0, true);

      cache.state.failWhen = () => false;
      cache.calls.length = 0;
      clock.advance(60000);
      await publisher.runInvalidations({ wait: true, timeoutMs: 1000 });
      assert.equal(final().state, 'acked');
      assert.deepEqual(cache.calls.map(scope), ['all-html', ...JSON.parse(final().urls)], 'the retry sends both scopes again');
      assert.equal(publisher.purgeLog().filter((e) => e.operationId === rb.operationId && e.phase === 'final').length, 1);
    } finally {
      publisher.close();
    }
  });
}
