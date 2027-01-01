import '../isolate-ledger.js';
// Publication progress in the redesigned Pages screen (overnight package 2026-10-25, section B;
// W3 semantics carried into the redesign). A REAL `foliwake admin` process, a fresh SeaweedFS test
// bucket and a fake Varnish (an HTTP server answering BAN, switchable between healthy and failing),
// with a real settle delay of SETTLE_MS between the commit and the final cache refresh.
//
// - preparing → committed ("published — cache refresh pending") → delivered ("Cache refresh
//   complete"): the commit is shown before the final refresh, and "delivered" is never shown
//   before the final BAN was acknowledged by the cache;
// - cache unreachable: published, never "failed"; after the unchanged bounded wait "Cache refresh
//   not confirmed" with the button that finishes it; a reload reconstructs the
//   pending state from the state database; the existing recovery completes it (no new release);
// - admin killed while the refresh is pending: the restarted admin reports it as pending (nobody
//   finishes it on its own, and it says so), never as complete, until `foliwake operation recover --wait`;
// - two concurrent publications of the same reviewed version: the existing queue runs them one
//   after the other; the second is "Already published" (no second release, no extra purge).
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { signIn as apiSignIn, startAdmin, waitFor, signInBrowser } from '../admin/helpers.js';
import { deleteTestBucket, s3Environment } from '../store/helpers.js';
import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';

const storeEnv = await s3Environment();

const SETTLE_MS = 3000;
// The admin's bounded wait for its own refresh (default: settle + 30 s): long enough for the final
// refresh at SETTLE_MS, short enough for the failing-cache case.
const REFRESH_TIMEOUT_MS = 7000;
const PURGE_TOKEN = 'progress-purge-token-value-7731';

describe('publication progress in Pages (real admin, fake cache, SeaweedFS)', { skip: storeEnv.skip || storeEnv.unreachable || false }, () => {
  let p;
  let store;
  let admin;
  let browser;
  let context;
  let page;
  let cache;
  const bans = [];
  const cacheState = { healthy: true };
  const saved = {};
  const errors = [];

  const bytes = async (key) => {
    const got = await store.get(key);
    return got.status === 'ok' ? got.body : null;
  };
  const json = async (key) => JSON.parse((await bytes(key)).toString('utf8'));
  const liveRef = async () => json('refs/live.json');
  /** The bytes live serves for `pagePath` (the entry's body blob of the live content release). */
  const liveBody = async (pagePath) => {
    const ref = await liveRef();
    const sr = await json(`site-releases/${ref.site_release}.json`);
    const cr = await json(`content-releases/${sr.content_release}.json`);
    const entry = cr.entries[pagePath];
    if (!entry) return null;
    const hex = String(entry.body).replace(/^sha256:/, '');
    return (await bytes(`blobs/sha256/${hex}`))?.toString('utf8') ?? null;
  };
  const helpFile = () => path.join(p.root, 'p-content', 'help.md');
  const setHelpTitle = (title) => writeFile(helpFile(), `---\nid: help\npath: /help\ntitle: ${title}\n---\n\n# ${title}\n\nHelp text ${title}.\n`);
  const quiet = async (fn) => {
    const log = console.log;
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = log;
    }
  };
  // `operation recover --wait` in this process: 0 once no refresh is pending, as its exit status.
  const recover = async () => {
    const runtime = createCliRuntime({ configFile: p.file, contentFolder: null, debug: false });
    try {
      const answer = await createOperatorCaller(runtime).operations.recover({ site: 'p', waitMs: 30_000 });
      return answer.engine.cacheRefresh.state === 'done' ? 0 : 3;
    } finally {
      await closeCore(runtime);
    }
  };

  async function openAdmin() {
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    // The publication result's phases as they appear, with the wall clock of this machine.
    await page.addInitScript(() => {
      window.__phases = [];
      let last = null;
      window.setInterval(() => {
        const el = document.querySelector('[data-testid="publish-result"]');
        const value = el ? `${el.dataset.phase}/${el.dataset.delivery}/${el.dataset.state}` : null;
        if (value !== last) {
          last = value;
          window.__phases.push({ t: Date.now(), value });
        }
      }, 20);
    });
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await page.evaluate(() => (window.location.hash = '#/sites/p/pages'));
    await page.getByTestId('path-strip').waitFor();
  }
  const phases = () => page.evaluate(() => window.__phases);
  const row = (pagePath) => page.locator(`tr[data-path="${pagePath}"]`);

  async function updatePreview() {
    await page.getByTestId('take-into-preview').click();
    await page.locator('[data-testid="take-result"], [data-testid="preview-progress"][data-state="succeeded"]').first().waitFor({ timeout: 60_000 });
    await row('/help').waitFor();
  }
  async function publishHelp() {
    await page.getByRole('button', { name: 'Select none' }).click();
    await row('/help').getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Publish 1 page', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  }
  const phaseOf = () => page.getByTestId('publish-result').getAttribute('data-phase');

  before(async () => {
    p = await makeProject({ ids: ['p'] });
    assert.match(p.site('p').store.bucket, /^foliwake-test-p-/, 'a fresh test bucket');
    store = createS3Store(p.site('p').store);
    // Raw TCP: Node's HTTP parser does not accept the BAN method (it answers 400 itself).
    cache = net.createServer((socket) => {
      let head = '';
      socket.on('data', (chunk) => {
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        const [line, ...lines] = head.split('\r\n\r\n')[0].split('\r\n');
        const method = line.split(' ')[0];
        const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
        const ok = cacheState.healthy && method === 'BAN' && headers['x-purge-token'] === PURGE_TOKEN;
        bans.push({ t: Date.now(), method, path: headers['x-ban-path'] ?? (headers['x-ban-all-html'] ? '*html' : null), status: ok ? 200 : 503 });
        const text = ok ? 'banned' : 'unavailable';
        socket.end(`HTTP/1.1 ${ok ? '200 OK' : '503 Service Unavailable'}\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\nConnection: close\r\n\r\n${text}`);
      });
      socket.on('error', () => {});
    });
    await new Promise((resolve) => cache.listen(0, '127.0.0.1', resolve));
    const config = JSON.parse(await readFile(p.file, 'utf8'));
    const site = config.sites[0];
    const contentFolder = site.sources[0].settings.root; // the single local folder of the site
    config.listeners = { livePort: 28680, previewPort: 28681 };
    config.cache = { url: `http://127.0.0.1:${cache.address().port}` };
    config.sites = [{ ...site, cache: { purgeTokenEnv: 'PROGRESS_PURGE_TOKEN' }, sources: [{ id: 'content', plugin: 'local-markdown', displayName: 'Pages', owns: ['=/', '/help', '/questions', '/support', '/other'], settings: { root: contentFolder } }] }];
    await writeFile(p.file, `${JSON.stringify(config, null, 2)}\n`);
    // The CLI commands of this process (init, recover) use the same settle delay and purge token as the admin.
    for (const [key, value] of Object.entries({ FOLIWAKE_SETTLE_DELAY_MS: String(SETTLE_MS), PROGRESS_PURGE_TOKEN: PURGE_TOKEN })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    assert.equal(await quiet(() => codePrepareThroughCore({ configFile: p.file, site: 'p' }).then((r) => r.code)), 0);
    admin = await startAdmin(p.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: String(SETTLE_MS), FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS: String(REFRESH_TIMEOUT_MS), PROGRESS_PURGE_TOKEN: PURGE_TOKEN } });
    browser = await launchBrowser();
    await openAdmin();
  });

  after(async () => {
    await context?.close();
    await browser?.close();
    await admin?.stop();
    await new Promise((resolve) => (cache ? cache.close(resolve) : resolve()));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (p) {
      await deleteTestBucket(p.site('p').store).catch(() => {});
      await p.cleanup();
    }
  });

  test('healthy cache: preparing → committed (cache refresh pending) → delivered only after the final refresh was acknowledged; live bytes are the new page', async () => {
    await setHelpTitle('Help one');
    await updatePreview();
    const generation = (await liveRef()).generation;
    const clicked = Date.now();
    await publishHelp();

    const result = page.getByTestId('publish-result');
    await page.locator('[data-testid="publish-result"][data-phase="committed"]').waitFor({ timeout: 30_000 });
    const committedSeen = Date.now();
    assert.equal(await result.getAttribute('data-delivery'), 'pending');
    assert.equal(await result.getAttribute('data-state'), 'running', 'the job still runs its own final refresh');
    assert.match(await result.innerText(), /^1 page published — cache update pending\. Open live/);
    assert.match(await result.getByTestId('refresh-pending').innerText(), /^Live is version \d+ since .+\. Visitors may briefly see the previous version until the cache update is complete \(expected shortly after .+\)\. The publication itself is done and is not rolled back; the cache update continues on the server even if you close this page\.$/);
    // Live already changed at the commit (the bytes the store serves), before the final refresh.
    assert.equal((await liveRef()).generation, generation + 1);
    assert.match(await liveBody('/help'), /Help one/);
    assert.ok(committedSeen - clicked < SETTLE_MS + 5000, `the commit is shown without waiting for the final refresh (${committedSeen - clicked} ms)`);
    // While the refresh is pending, the next publication waits (existing queue): the reason is explained.
    assert.match(await page.getByTestId('blocked-reasons').innerText(), /The previous publication is live; its cache update is still running\./);

    await page.locator('[data-testid="publish-result"][data-phase="delivered"]').waitFor({ timeout: REFRESH_TIMEOUT_MS + 10_000 });
    assert.equal(await result.getAttribute('data-delivery'), 'complete');
    assert.match(await result.innerText(), /^1 page published\. Cache update complete\./);
    assert.match(await result.getByTestId('refresh-complete').innerText(), /^Live is version \d+; the final cache update was acknowledged at .+\.$/);

    // Never "delivered" before the cache acknowledged the final (delayed) refresh.
    const seen = await phases();
    const firstCommitted = seen.find((s) => s.value?.startsWith('committed/'));
    const firstDelivered = seen.find((s) => s.value?.startsWith('delivered/'));
    assert.ok(firstCommitted && firstDelivered && firstCommitted.t < firstDelivered.t, JSON.stringify(seen));
    assert.ok(!seen.some((s) => /^(failed|unconfirmed)\//.test(s.value ?? '')), `no failed-looking state: ${JSON.stringify(seen)}`);
    // The UI polls once a second, so the commit happened at most ~1 s before it was first shown.
    const finalBan = bans.find((b) => b.status === 200 && b.t >= firstCommitted.t - 1500 + SETTLE_MS);
    assert.ok(finalBan, `a final BAN after the settle delay: ${JSON.stringify(bans)}`);
    assert.ok(firstDelivered.t >= finalBan.t, `delivered (${firstDelivered.t}) only after the final BAN was answered (${finalBan.t})`);

    // A reload reconstructs the state from the server: the durable line says complete.
    await page.reload();
    await page.getByTestId('pages-panel').waitFor();
    // Complete: one plain line in step 3 of the path strip (no separate note).
    await page.locator('[data-testid="live-cache"][data-cache="complete"]').waitFor();
    assert.equal(await page.getByTestId('live-cache').innerText(), 'Cache updated');
  });

  test('cache unreachable: published, never failed; "not confirmed" with the explicit recovery action; a reload rebuilds it from the state database; `foliwake operation recover --wait` completes it without a new release', async () => {
    await setHelpTitle('Help two');
    await updatePreview();
    cacheState.healthy = false;
    const before = bans.length;
    const mark = (await phases()).length;
    await publishHelp();
    const result = page.getByTestId('publish-result');
    await page.locator('[data-testid="publish-result"][data-phase="committed"]').waitFor({ timeout: 30_000 });
    assert.match(await liveBody('/help'), /Help two/, 'live changed at the commit although the cache is down');
    const generation = (await liveRef()).generation;

    await page.locator('[data-testid="publish-result"][data-phase="unconfirmed"]').waitFor({ timeout: REFRESH_TIMEOUT_MS + 15_000 });
    assert.equal(await result.getAttribute('data-state'), 'succeeded', 'a pending refresh never makes the publication a failure');
    assert.equal(await result.getAttribute('data-delivery'), 'pending');
    assert.match(await result.innerText(), /^1 page published\. Open live/);
    assert.match(await result.getByTestId('refresh-pending').innerText(), /^Cache update not confirmed yet\. Live is version \d+ and stays published \(nothing is rolled back\); visitors may still see the previous version until the update is finished\.$/);
    // The recovery action is visible in the main view (not only in the closed Troubleshooting); the raw reason is in Troubleshooting.
    const offer = await result.getByTestId('recover-action').innerText();
    assert.match(offer, /^Finishing sends the cache update again .* It publishes no pages again\.\s+Finish it$/);
    assert.equal(await result.getByTestId('delivery-troubleshooting').getAttribute('open'), null, 'Troubleshooting stays closed');
    assert.match((await result.getByTestId('refresh-reason').textContent()) ?? '', /^Reason: .+$/);
    const seen = (await phases()).slice(mark);
    assert.ok(!seen.some((s) => /^(delivered|failed|noop)\//.test(s.value ?? '')), `never delivered nor failed: ${JSON.stringify(seen)}`);
    assert.ok(bans.slice(before).length > 0 && bans.slice(before).every((b) => b.status === 503), 'every purge attempt was refused by the cache');

    // Reload: the job ended, so the screen rebuilds the state from the durable record.
    await page.reload();
    await page.getByTestId('pages-panel').waitFor();
    const note = page.locator('[data-testid="live-delivery"][data-delivery="pending"]');
    await note.waitFor();
    assert.match(await note.innerText(), new RegExp(`^Live version ${generation} is published — cache update pending\\.`));
    assert.match(await note.getByTestId('live-delivery-action').innerText(), /It stays recorded\.$/);
    assert.equal(await page.getByTestId('publish-result').count(), 0, 'no stale per-job result after the reload');

    // The existing recovery, once the cache answers again.
    cacheState.healthy = true;
    assert.equal(await recover(), 0, 'recover --wait finished the pending refresh');
    assert.equal((await liveRef()).generation, generation, 'recovery publishes nothing again');
    assert.ok(bans.slice(before).some((b) => b.status === 200), 'the refresh was sent again and acknowledged');
    await page.getByTestId('check-now').click();
    await page.locator('[data-testid="live-cache"][data-cache="complete"]').waitFor();
  });

  test('admin killed while the refresh is pending: the restarted admin says pending (and that nobody finishes it), never complete, until recover --wait', async () => {
    await setHelpTitle('Help three');
    await updatePreview();
    await publishHelp();
    await page.locator('[data-testid="publish-result"][data-phase="committed"]').waitFor({ timeout: 30_000 });
    const generation = (await liveRef()).generation;
    assert.match(await liveBody('/help'), /Help three/);
    const killedAt = Date.now();
    admin.child.kill('SIGKILL');
    await admin.stop();
    await context.close();

    admin = await startAdmin(p.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: String(SETTLE_MS), FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS: String(REFRESH_TIMEOUT_MS), PROGRESS_PURGE_TOKEN: PURGE_TOKEN } });
    await openAdmin();
    const note = page.locator('[data-testid="live-delivery"][data-delivery="pending"]');
    await note.waitFor();
    assert.match(await note.innerText(), new RegExp(`^Live version ${generation} is published — cache update pending\\.`));
    const action = await note.getByTestId('live-delivery-action').innerText();
    assert.match(action, /^No publication of this server is finishing it: it was published elsewhere, /);
    assert.match(action, / or the server restarted\. It stays recorded\.$/);

    // Past the time the final refresh was due, it is still pending: the restarted admin does not finish it.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, killedAt + SETTLE_MS + 1500 - Date.now())));
    const client = await apiSignIn(admin);
    const view = (await client.get('/api/sites/p/release')).json;
    assert.equal(view.live.delivery.state, 'pending', JSON.stringify(view.live.delivery));
    assert.equal((await client.get('/api/sites/p/operations')).json.operations.length, 0, 'the restarted admin has no job for it');
    await page.getByTestId('check-now').click();
    await note.waitFor();

    assert.equal(await recover(), 0);
    assert.equal((await liveRef()).generation, generation, 'no duplicate publication');
    await page.getByTestId('check-now').click();
    await page.locator('[data-testid="live-cache"][data-cache="complete"]').waitFor();
  });

  test('two concurrent publications of the same reviewed version: queued, the second is "Already published"; one release, no extra refresh', async () => {
    await setHelpTitle('Help four');
    await updatePreview();
    const client = await apiSignIn(admin);
    const view = (await client.get('/api/sites/p/release')).json;
    const help = view.pages.find((pg) => pg.path === '/help');
    assert.ok(help?.selectable, 'the edited page is publishable');
    const generation = (await liveRef()).generation;
    const { live, ...reviewed } = view.expect;
    const body = { pages: [help.pageId], expect: reviewed, useSelected: [] };
    const [a, b] = await Promise.all([client.post('/api/sites/p/publish', body), client.post('/api/sites/p/publish', body)]);
    assert.ok([a.status, b.status].every((s) => s === 202 || s === 200), `${a.status} ${a.text} / ${b.status} ${b.text}`);
    const ids = [a.json.job.id, b.json.job.id];
    let jobs = [];
    await waitFor(async () => {
      jobs = (await client.get('/api/sites/p/operations')).json.operations.filter((j) => ids.includes(j.id));
      return jobs.length === 2 && jobs.every((j) => j.state !== 'running');
    }, 'both publications ended', 2 * (REFRESH_TIMEOUT_MS + 10_000));
    const states = jobs.map((j) => `${j.state}:${j.result?.state}:${j.delivery?.state ?? 'none'}`).sort();
    assert.deepEqual(states, ['succeeded:done:complete', 'succeeded:noop:none'], JSON.stringify(jobs.map((j) => ({ state: j.state, result: j.result, delivery: j.delivery, message: j.message }))));
    assert.equal((await liveRef()).generation, generation + 1, 'exactly one new release');
    assert.match(await liveBody('/help'), /Help four/);
    // One that names the live version the person saw, as the dashboard does, is refused: live is another one now.
    assert.match(live, /^sr_/);
    const late = (await client.post('/api/sites/p/publish', { ...body, expect: view.expect })).json.job.id;
    const ended = async () => (await client.get(`/api/sites/p/operations/${late}`)).json;
    await waitFor(async () => (await ended()).state !== 'running', 'the late publication ended', 30_000);
    assert.deepEqual([(await ended()).state, (await ended()).code], ['failed', 'PUBLISH_SUPERSEDED']);
    assert.equal((await liveRef()).generation, generation + 1);
    // The UI shows the noop as such (the Recent activity line).
    await page.getByTestId('check-now').click();
    assert.deepEqual(errors, []);
  });
});
