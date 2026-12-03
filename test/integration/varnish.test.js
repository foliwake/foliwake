// The live origin behind a real Varnish container. A small proxy sits
// between Varnish and the origin so tests can hold a response (stale refill
// after purge) and shorten the shared-cache TTL (outage grace).
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { startVarnish } from '../helpers/varnish.js';
import { createWorkspace } from './helpers.js';

const SETTLE_MS = 600;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Proxy controls: hold(path) delays the next response for that path until release();
// ttl(seconds) rewrites CDN-Cache-Control max-age; down() answers 502 like a dead origin.
function startProxy(targetPort) {
  const state = { held: new Map(), ttl: null, down: false };
  const server = http.createServer((req, res) => {
    if (state.down) {
      res.writeHead(502);
      return res.end();
    }
    const upstream = http.request({ host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers }, async (up) => {
      const chunks = [];
      for await (const chunk of up) chunks.push(chunk);
      const headers = { ...up.headers };
      if (state.ttl !== null && headers['cdn-cache-control']) {
        headers['cdn-cache-control'] = headers['cdn-cache-control'].replace(/max-age=\d+/, `max-age=${state.ttl}`);
      }
      const hold = state.held.get(req.url);
      if (hold) {
        state.held.delete(req.url);
        hold.fetched();
        await hold.released;
      }
      res.writeHead(up.statusCode, headers);
      res.end(Buffer.concat(chunks));
    });
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        state,
        hold(pathname) {
          let release;
          let fetched;
          const entry = {
            released: new Promise((r) => (release = r)),
            fetchedPromise: new Promise((r) => (fetched = r)),
          };
          entry.fetched = fetched;
          state.held.set(pathname, entry);
          return { release, fetched: entry.fetchedPromise };
        },
        close: () => new Promise((r) => server.close(r)),
      }),
    ),
  );
}

describe('live origin behind Varnish', () => {
  let workspace;
  let store;
  let originServer;
  let proxy;
  let varnish;
  let publisher;
  let purgeFails = false;
  const purgeLog = [];

  const cached = async (pathname, headers = {}) => {
    const res = await fetch(varnish.endpoint + pathname, { headers });
    return { status: res.status, cache: res.headers.get('x-cache'), etag: res.headers.get('etag'), body: await res.text(), headers: res.headers };
  };

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    originServer = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    proxy = await startProxy(originServer.address().port);
    varnish = await startVarnish({ backendPort: proxy.port });
    const varnishPurger = createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.token });
    publisher = await createPublisher({
      store,
      dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'),
      cwd: workspace.cwd,
      site: 'test',
      settleDelayMs: SETTLE_MS,
      purger: {
        kind: varnishPurger.kind,
        target: varnishPurger.target,
        async purge(call) {
          purgeLog.push({ ...call, at: Date.now(), failed: purgeFails });
          if (purgeFails) throw new Error('injected purge failure');
          return varnishPurger.purge(call);
        },
      },
    });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    const published = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
    await publisher.runInvalidations({ wait: true });
    await varnish.waitForProbe();
  });

  after(async () => {
    publisher?.close();
    await varnish?.remove();
    await proxy?.close();
    await new Promise((r) => originServer?.close(r) ?? r());
    await workspace?.remove();
  });

  test('HTML and immutable assets are cached; browsers still revalidate', async () => {
    await cached('/');
    const second = await cached('/');
    assert.equal(second.cache, 'HIT');
    assert.equal(second.headers.get('cache-control'), 'public, max-age=0');
    assert.equal(second.headers.get('cdn-cache-control'), null, 'CDN directive is not forwarded to browsers');
    const css = second.body.match(/href="(\/code\/[^"]+)"/)[1];
    await cached(css);
    const asset = await cached(css);
    assert.equal(asset.cache, 'HIT');
    assert.match(asset.headers.get('cache-control'), /immutable/);
  });

  test('a content publication purges only that page; commit, purge and visibility are measured separately', async (t) => {
    await cached('/questions');
    const homeBefore = await cached('/');
    assert.equal(homeBefore.cache, 'HIT');
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study in a tunnel?');

    const started = Date.now();
    purgeLog.length = 0;
    const result = await publisher.publish({ pages: ['questions'], requestedBy: 'test' });
    const committedMs = Date.now() - started;
    assert.equal(result.state, 'committed');
    const immediate = purgeLog.find((p) => p.phase === 'immediate');
    assert.deepEqual(immediate.urls, ['/questions']);

    let visibleMs = null;
    while (Date.now() - started < 5000) {
      if ((await cached('/questions')).body.includes('Can I study in a tunnel?')) {
        visibleMs = Date.now() - started;
        break;
      }
      await sleep(20);
    }
    assert.notEqual(visibleMs, null, 'new content visible through the cache');
    const home = await cached('/');
    assert.equal(home.cache, 'HIT', 'other pages stay cached');
    assert.equal(home.etag, homeBefore.etag);

    await publisher.runInvalidations({ wait: true });
    const final = purgeLog.find((p) => p.phase === 'final');
    assert.ok(final, 'final purge sent after the settle delay');
    t.diagnostic(`commit ${committedMs} ms; immediate purge +${immediate.at - started} ms; visible via cache +${visibleMs} ms; final purge +${final.at - started} ms (settle ${SETTLE_MS} ms)`);
  });

  test('query-string variants of a page are purged with it, on publish and unpublish', async () => {
    const variant = '/questions?utm_source=review';
    await cached(variant);
    assert.equal((await cached(variant)).cache, 'HIT');
    await workspace.replace('content/questions.md', 'When are my edits published?', 'When do edits go live?');
    assert.equal((await publisher.publish({ pages: ['questions'], requestedBy: 'test' })).state, 'committed');
    await publisher.runInvalidations({ wait: true });
    assert.match((await cached(variant)).body, /When do edits go live\?/, 'query variant refreshed');

    await cached(variant);
    assert.equal((await publisher.unpublish({ pages: ['questions'], requestedBy: 'test' })).state, 'committed');
    await publisher.runInvalidations({ wait: true });
    assert.equal((await cached('/questions')).status, 404);
    assert.equal((await cached(variant)).status, 404, 'query variant purged after unpublish');
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['questions'], requestedBy: 'test' })).state));
    await publisher.runInvalidations({ wait: true });
  });

  test('a response that read the old pointer cannot keep the old page cached after the final purge', async () => {
    await workspace.replace('content/help.md', 'We are here to help', 'Help, version 2');
    // Empty the cache entry, then start a request that fetches the OLD page and is held.
    await fetch(varnish.endpoint + '/', { method: 'BAN', headers: { 'X-Purge-Token': varnish.token, 'X-Ban-Path': '/help' } }).then((r) => r.arrayBuffer());
    const held = proxy.hold('/help');
    const inFlight = cached('/help');
    await held.fetched;

    const result = await publisher.publish({ pages: ['help'], requestedBy: 'test' });
    assert.equal(result.state, 'committed');
    held.release(); // the old body now lands in the cache, after the immediate purge
    assert.match((await inFlight).body, /We are here to help/);
    const refilled = await cached('/help');
    assert.equal(refilled.cache, 'HIT');
    assert.match(refilled.body, /We are here to help/, 'the race really refilled the old page');

    await publisher.runInvalidations({ wait: true });
    const after = await cached('/help');
    assert.match(after.body, /Help, version 2/, 'the required final purge removes the refilled page');
  });

  test('a failing purge is retried durably; the cached page converges once the purge succeeds', async () => {
    await cached('/');
    await workspace.replace('content/index.md', 'title: Learn at your own pace', 'title: Purge retry headline');
    purgeFails = true;
    const result = await publisher.publish({ pages: ['home'], requestedBy: 'test' });
    assert.equal(result.state, 'committed');
    const stale = await cached('/');
    assert.equal(stale.cache, 'HIT');
    assert.doesNotMatch(stale.body, /Purge retry headline/, 'cache still holds the old page while purges fail');
    assert.ok((await publisher.status()).pendingInvalidations > 0);

    purgeFails = false;
    await publisher.runInvalidations({ wait: true });
    assert.equal((await publisher.status()).pendingInvalidations, 0);
    assert.match((await cached('/')).body, /Purge retry headline/);
  });

  test('promoting new code purges all HTML; the old code files stay cached and servable', async (t) => {
    await cached('/');
    await cached('/questions');
    const before = await cached('/');
    assert.equal(before.cache, 'HIT');
    const oldCss = before.body.match(/href="(\/code\/[^"]+)"/)[1];
    await cached(oldCss);

    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* code B */\n`);
    await workspace.commit('Code B');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    purgeLog.length = 0;
    const started = Date.now();
    const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
    assert.equal(purgeLog.find((p) => p.phase === 'immediate')?.allHtml, true, 'code promotion purges all HTML');

    for (const pathname of ['/', '/questions']) {
      const page = await cached(pathname);
      assert.equal(page.cache, 'MISS', `${pathname} was purged`);
      assert.ok(page.body.includes(`/code/${prepared.codeRelease}/`), `${pathname} references the new code`);
    }
    const visibleMs = Date.now() - started;
    const old = await cached(oldCss);
    assert.equal(old.status, 200);
    assert.equal(old.cache, 'HIT', 'immutable old code is not purged');
    await publisher.runInvalidations({ wait: true });
    t.diagnostic(`code promotion: all HTML refreshed through the cache within ${visibleMs} ms of the request`);
  });

  test('requests with credentials or spoofed branch hosts never read from or fill the shared cache', async () => {
    const withAuth = await cached('/questions', { Authorization: 'Basic eDp5' });
    assert.equal(withAuth.cache, 'MISS');
    const labelled = await fetch(varnish.endpoint + '/questions', { headers: { Host: 'feature-x--12345678.localhost' } });
    const body = await labelled.text();
    assert.match(body, /data-env="live"/, 'the live origin behind the cache serves only live content');
  });

  test('origin outage: expired warm pages are served stale within grace; cold misses fail', async () => {
    proxy.state.ttl = 1;
    await fetch(varnish.endpoint + '/', { method: 'BAN', headers: { 'X-Purge-Token': varnish.token, 'X-Ban-All-Html': '1' } }).then((r) => r.arrayBuffer());
    await cached('/'); // warm with a 1 s TTL
    await sleep(1500); // expired, still within grace
    proxy.state.down = true;
    await varnish.waitForProbe();
    const warm = await cached('/');
    assert.equal(warm.status, 200, 'expired warm page served from grace while the origin is down');
    const cold = await cached('/questions');
    assert.equal(cold.status, 503, 'a page not in cache cannot be served');
    proxy.state.down = false;
    proxy.state.ttl = null;
    await varnish.waitForProbe();
    assert.equal((await cached('/questions')).status, 200);
  });

  // fix-cache-refresh: a publication made while no cache was configured
  // (current engine: nothing queued) never purges the cache connected
  // afterwards. A legacy row (older engine, recording purger, no target) is
  // not provably cache-less: it is purged once,
  // and only its own page.
  test('no-cache publications never purge the cache connected later; a legacy row purges only its own page once; warm unrelated pages stay cached', async () => {
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    const noCache = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: SETTLE_MS, purger: null });
    await workspace.replace('content/questions.md', 'When do edits go live?', 'When do edits go live (no cache)?');
    const done = await noCache.publish({ pages: ['questions'], requestedBy: 'cli' });
    noCache.close();
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.equal(done.invalidation, 'not_required');

    // An engine from before this change, without a cache: the recording
    // purger acknowledged the immediate phase, the final one was never drained.
    const legacy = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: SETTLE_MS });
    await workspace.replace('content/questions.md', 'When do edits go live (no cache)?', 'When do edits go live (legacy)?');
    const old = await legacy.publish({ pages: ['questions'], requestedBy: 'cli' });
    legacy.close();
    assert.equal(old.state, 'committed');
    const raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE invalidations SET target = NULL WHERE operation_id = ?').run(old.operationId);
    raw.prepare('UPDATE purge_log SET purger = NULL, target = NULL, operation_id = NULL, invalidation_id = NULL WHERE operation_id = ?').run(old.operationId);
    raw.close();

    // The cache is connected afterwards: it starts empty, then is warmed.
    await fetch(varnish.endpoint + '/', { method: 'BAN', headers: { 'X-Purge-Token': varnish.token, 'X-Ban-All-Html': '1' } }).then((r) => r.arrayBuffer());
    const warm = {};
    for (const pathname of ['/', '/questions', '/help']) {
      await cached(pathname);
      warm[pathname] = await cached(pathname);
      assert.equal(warm[pathname].cache, 'HIT', pathname);
    }
    assert.match(warm['/questions'].body, /When do edits go live \(legacy\)\?/);

    await sleep(SETTLE_MS + 100); // the legacy final row is due
    purgeLog.length = 0;
    const recovered = await publisher.recover();
    const drained = await publisher.runInvalidations({ wait: true, timeoutMs: 10000 });
    assert.equal(drained.pending, 0, JSON.stringify(drained));
    assert.equal(recovered.invalidations.notRequired ?? 0, 0, JSON.stringify(recovered.invalidations));
    assert.deepEqual(
      purgeLog.map((call) => [call.phase, call.urls, call.allHtml]),
      [['final', ['/questions'], false]],
      'one BAN: the legacy row\'s final phase; nothing for the no-cache publication',
    );
    assert.equal((await publisher.status()).operations.find((o) => o.operation_id === old.operationId).state, 'done');
    for (const pathname of ['/', '/help']) {
      const page = await cached(pathname);
      assert.equal(page.cache, 'HIT', `${pathname} stays cached`);
      assert.equal(page.etag, warm[pathname].etag, pathname);
    }
    const evicted = await cached('/questions');
    assert.notEqual(evicted.cache, 'HIT', '/questions was purged by the legacy row');
    assert.equal(evicted.etag, warm['/questions'].etag, 'and refetched unchanged');
  });

  test('a real Varnish purge evicts only its page and writes accurate purge_log audit rows (no token)', async () => {
    const warm = {};
    for (const pathname of ['/', '/questions', '/help']) {
      await cached(pathname);
      warm[pathname] = await cached(pathname);
      assert.equal(warm[pathname].cache, 'HIT', pathname);
    }
    await workspace.replace('content/help.md', 'Help, version 2', 'Help, version 3');
    purgeLog.length = 0;
    const result = await publisher.publish({ pages: ['help'], requestedBy: 'test' });
    assert.equal(result.state, 'committed');
    await publisher.runInvalidations({ wait: true });

    const help = await cached('/help');
    assert.equal(help.cache, 'MISS');
    assert.match(help.body, /Help, version 3/);
    for (const pathname of ['/', '/questions']) {
      const page = await cached(pathname);
      assert.equal(page.cache, 'HIT', `${pathname} stays cached`);
      assert.equal(page.etag, warm[pathname].etag, pathname);
    }

    const rows = publisher.invalidations(result.operationId);
    assert.deepEqual(rows.map((r) => [r.phase, r.state]), [['immediate', 'acked'], ['final', 'acked']]);
    const audit = publisher.purgeLog().filter((entry) => entry.operationId === result.operationId);
    assert.deepEqual(
      audit.map((e) => [e.phase, e.urls, e.allHtml, e.invalidationId, e.purger, e.target, e.at]),
      rows.map((r) => [r.phase, ['/help'], false, r.id, 'varnish', `varnish ${varnish.endpoint}`, r.acked_at]),
    );
    assert.equal(purgeLog.length, audit.length, 'one audit row per BAN request sent');
    assert.ok(!JSON.stringify(publisher.purgeLog()).includes(varnish.token), 'the purge token is never recorded');
  });
});
