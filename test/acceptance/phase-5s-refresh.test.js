// review 2: the real CLI with a CDN that refuses every purge. Each
// committed operation reports what it changed (live or only the preview) and
// that the cache refresh is pending, exits 0 (the commit is confirmed) and
// never hangs; `recover --wait` is bounded, exits 3 and keeps the pending
// refreshes for the next attempt; with no cache configured they are kept
// (never acknowledged without a purge); with a working cache it completes and
// reports the real count.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { SKIP_STORE, createAcceptanceEnv } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const PENDING = /CDN cache refresh is pending; visitors may still see the previous version\. Reason: the cache purge failed .*Run `foliwake operation recover --wait` to finish it\./;

// A loopback port with nothing listening: every purge is refused.
const closedPort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// A cache purge endpoint that acknowledges every BAN (counts them). Raw TCP:
// Node's HTTP parser rejects the BAN method with 400.
const workingCdn = () =>
  new Promise((resolve) => {
    const state = { bans: 0 };
    const server = net.createServer((socket) => {
      let head = '';
      socket.on('data', (chunk) => {
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        if (head.startsWith('BAN ')) state.bans++;
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => server.close(r)) }));
  });

describe('review 2: bounded cache refresh waits in the CLI', { skip: SKIP_STORE }, () => {
  let acc;
  let brokenCdn;
  const run = async (args, extraEnv = brokenCdn) => {
    const started = Date.now();
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: acc.workspace.cwd, env: { ...acc.env, ...extraEnv } });
      return { code: 0, stdout, stderr, ms: Date.now() - started };
    } catch (error) {
      return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '', ms: Date.now() - started };
    }
  };

  // The site's cache, named in its configuration.
  const WITH_CACHE = { cache: { purgeTokenEnv: 'TEST_PURGE_TOKEN' } };
  const configureCache = (site) => writeSiteConfig(acc.workspace.cwd, { bucket: acc.config.store.bucket, ...site });

  before(async () => {
    acc = await createAcceptanceEnv({ site: WITH_CACHE });
    brokenCdn = { TEST_PURGE_TOKEN: 'test-token', FOLIWAKE_CACHE_URL: `http://127.0.0.1:${await closedPort()}` };
  });
  after(async () => {
    await acc?.dispose();
  });

  test('every committed operation: its own wording, refresh pending, exit 0, bounded', async () => {
    // Release 1 is a live write through core: exit 3 while its own refresh is pending.
    const init = await run(['code', 'prepare', '--wait-timeout', '1']);
    assert.equal(init.code, 3, init.stdout + init.stderr);
    assert.match(init.stdout, /^Created the site: release 1 with this code and no pages \(sr_[0-9a-f]{32}, generation 1\)\./m);
    assert.match(init.stdout, /^Cache refresh still pending \(the cache purge failed .*\); `foliwake operation recover --wait` finishes it\./m);
    const codeA = JSON.parse((await run(['site', 'status', '--json'])).stdout).live.code_release;

    const published = await run(['publish', 'home', 'help', '--wait', '--wait-timeout', '1']);
    assert.equal(published.code, 0, published.stderr);
    assert.match(published.stdout, new RegExp(`^Release published \\(release 2, sr_[0-9a-f]{32}\\); ${PENDING.source}`, 'm'));
    assert.ok(published.ms < 20000, `bounded (${published.ms} ms)`);

    const json = await run(['publish', 'questions', '--wait', '--wait-timeout', '1', '--json']);
    assert.equal(json.code, 0, json.stderr);
    const result = JSON.parse(json.stdout);
    assert.equal(result.state, 'committed');
    assert.equal(result.cacheRefresh.state, 'pending');
    assert.match(result.cacheRefresh.reason, /cache purge failed/);

    // A live write through core waits (bounded) for its own refresh and exits 3 while it is pending (as `operation recover --wait`).
    const unpublished = await run(['page', 'unpublish', '--latest-live', '--yes', 'questions', '--wait-timeout', '1']);
    assert.equal(unpublished.code, 3, unpublished.stdout + unpublished.stderr);
    assert.match(unpublished.stdout, /^Unpublished questions \(sr_[0-9a-f]{32}, generation 4\)\./m);
    assert.match(unpublished.stdout, /^Cache refresh still pending \(the cache purge failed .*\); `foliwake operation recover --wait` finishes it\./m);

    // Code: prepare (no live change, no refresh), promote, roll back.
    await acc.workspace.write('styles/styles.css', `${await acc.workspace.read('styles/styles.css')}\n/* code B */\n`);
    await acc.workspace.commit('code B');
    const prepared = JSON.parse((await run(['code', 'prepare', '--json'])).stdout);
    assert.equal(prepared.delivery, undefined, 'a prepared release changes nothing visitors see');
    const codeB = prepared.result.codeRelease;
    assert.ok(codeB && codeB !== codeA);
    const prepareText = await run(['code', 'prepare']);
    assert.doesNotMatch(prepareText.stdout, /cache refresh|visitors|Release published/i);
    // Live writes through core: exit 3 while their own refresh is pending (as `page unpublish` above).
    const promoted = await run(['code', 'release', codeB, '--latest-live', '--wait-timeout', '1']);
    assert.equal(promoted.code, 3, promoted.stdout + promoted.stderr);
    assert.match(promoted.stdout, new RegExp(`^Released ${codeB} as live code \\(sr_[0-9a-f]{32}, generation 5\\)\\.`, 'm'));
    assert.match(promoted.stdout, /^Cache refresh still pending \(the cache purge failed .*\); `foliwake operation recover --wait` finishes it\./m);
    const rolledBack = await run(['code', 'rollback', codeA, '--latest-live', '--yes', '--wait-timeout', '1']);
    assert.equal(rolledBack.code, 3, rolledBack.stdout + rolledBack.stderr);
    assert.match(rolledBack.stdout, new RegExp(`^Live code rolled back to ${codeA} \\(sr_[0-9a-f]{32}, generation 6\\)\\.`, 'm'));

    // Preview changes only refs/preview.json: no CDN refresh, never a live claim.
    const preview = await run(['preview', 'home']);
    assert.equal(preview.code, 0, preview.stderr);
    assert.match(preview.stdout, /^Preview updated home → release \d+/m);
    assert.doesNotMatch(preview.stdout, /is live|live (?:now|changed)|visitors|Release published|cache refresh/i);
    const previewWait = await run(['preview', 'home', '--wait']);
    assert.equal(previewWait.code, 2, 'preview has no --wait (nothing to refresh)');
  });

  test('recover --wait: bounded, exit 3, pending refreshes stay recorded; with a working purger it completes (exit 0)', async () => {
    const before = JSON.parse((await run(['site', 'status', '--json'])).stdout).pendingInvalidations;
    assert.ok(before > 0);
    const stuck = await run(['operation', 'recover', '--wait', '--wait-timeout', '2']);
    assert.equal(stuck.code, 3, stuck.stdout + stuck.stderr);
    assert.ok(stuck.ms < 30000, `bounded (${stuck.ms} ms)`);
    assert.match(stuck.stdout, /Cache refresh not finished after 2 s: \d+ refresh\(es\) done, \d+ still pending \(the cache purge failed .*\)\. They stay recorded; run `foliwake operation recover --wait` again\./);
    const json = await run(['operation', 'recover', '--wait', '--wait-timeout', '1', '--json']);
    assert.equal(json.code, 3);
    const report = JSON.parse(json.stdout);
    assert.equal(report.engine.cacheRefresh.state, 'pending');
    assert.ok(report.engine.cacheRefresh.pending > 0);
    assert.match(report.engine.cacheRefresh.reason, /cache purge failed/);
    assert.ok(JSON.parse((await run(['site', 'status', '--json'])).stdout).pendingInvalidations > 0, 'still recorded for the next attempt');

    // The cache is removed from the configuration: the refreshes recorded for
    // it are kept and reported at once (waiting cannot finish them), never
    // acknowledged without a purge.
    const pendingBefore = JSON.parse((await run(['site', 'status', '--json'])).stdout).pendingInvalidations;
    await configureCache({});
    const removed = await run(['operation', 'recover', '--wait', '--wait-timeout', '60'], {});
    assert.equal(removed.code, 3, removed.stdout + removed.stderr);
    assert.ok(removed.ms < 30000, `reported at once (${removed.ms} ms)`);
    assert.match(removed.stdout, /^Cache refresh: 0 refresh\(es\) done, \d+ kept pending: \d+ cache refresh\(es\) were recorded for a cache, and no cache is configured now; they are kept and run once the cache is configured again\.$/m);
    const noCache = JSON.parse((await run(['site', 'status', '--json'], {})).stdout);
    assert.equal(noCache.pendingInvalidations, pendingBefore, 'kept, not acknowledged');
    assert.equal(noCache.cache.configured, false);

    // A working cache: everything completes, and recover reports how many refreshes it ran.
    const cdn = await workingCdn();
    await configureCache(WITH_CACHE);
    try {
      const healed = await run(['operation', 'recover', '--wait', '--wait-timeout', '120'], { TEST_PURGE_TOKEN: 'test-token', FOLIWAKE_CACHE_URL: cdn.url });
      assert.equal(healed.code, 0, healed.stdout + healed.stderr);
      const done = Number(healed.stdout.match(/^Cache refresh done \((\d+) refresh\(es\) done\)\.$/m)?.[1]);
      assert.ok(done > 0, `the real count, not 0: ${healed.stdout}`);
      assert.ok(done <= pendingBefore);
      assert.ok(cdn.state.bans >= done, `every acknowledged refresh sent at least one BAN (${cdn.state.bans} for ${done})`);
      assert.equal(JSON.parse((await run(['site', 'status', '--json'], {})).stdout).pendingInvalidations, 0);
    } finally {
      await cdn.close();
    }
  });
});
