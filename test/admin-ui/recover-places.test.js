// «Finish it» at each place of the dashboard that says something stopped halfway, on the fixture API with routed
// answers: History's change to live, Code's release, Pages' preview update and unknown cache update, the storage
// reset. The whole way through a real server is recover-action.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';
import { routeHistory } from './history-routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AT = new Date(Date.now() - 60_000).toISOString();
const DURING = new Date(Date.now() - 45_000).toISOString();
const LATER = new Date(Date.now() - 30_000).toISOString();
const ID = `co_${'a'.repeat(32)}`;

const commit = (over) => ({
  operation_id: 'op_1',
  kind: 'content_publish',
  state: 'commit_unknown',
  pages: [],
  created_at: DURING,
  message: null,
  generation: null,
  ...over,
});
const operation = (over) => ({
  id: ID,
  kind: 'rollback',
  site: 'learn',
  state: 'unknown',
  cancellable: false,
  cancelRequested: false,
  startedAt: AT,
  ...over,
});

let outDir;
let server;
let browser;
const errors = [];

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-recover-ui-'));
  const { build } = await import('vite');
  const configFile = path.join(ROOT, 'admin-ui/vite.config.ts');
  await build({ configFile, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  server = await startFixtureServer({ dir: outDir, env: {}, delayMs: 0 });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
  assert.deepEqual(errors, []);
});

/**
 * A page with an engine behind it: `engine.commits` is what `sites.status` lists, `engine.answer` what recovery
 * says; recovery settles every open commit as `engine.settlesAs`. `engine.sent` counts the recoveries.
 */
async function open() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const cacheRefresh = { state: 'done', processed: 0, pending: 0, held: 0, reason: null };
  const engine = { commits: [], operations: [], cacheRefresh, settlesAs: 'done', generation: 8, sent: 0 };
  const rpc = (name, answer) =>
    page.route(new RegExp(`/api/rpc/${name.replace('.', '[.]')}([?]|$)`), async (route) => {
      const url = new URL(route.request().url());
      const input = route.request().postDataJSON() ?? JSON.parse(url.searchParams.get('input') ?? '{}');
      await route.fulfill({ json: { result: { data: await answer(input) } } });
    });
  const access = { site: 'learn', installation: true, role: null, live: false };
  await rpc('sites.access', () => ({ ...access, actions: { preview: true, 'release.rollback': true } }));
  await rpc('sites.status', () => ({
    site: 'learn',
    live: { generation: engine.generation, site_release: 'sr_live' },
    operations: engine.commits,
  }));
  await rpc('operations.recover', () => {
    engine.sent += 1;
    const isOpen = (c) => c.state === 'commit_unknown';
    const interrupted = engine.commits.filter(isOpen).length;
    engine.commits = engine.commits.map((c) => (isOpen(c) ? { ...c, state: engine.settlesAs } : c));
    engine.onRecover?.();
    const live = { generation: engine.generation, siteRelease: 'sr_live' };
    const { cacheRefresh: refresh } = engine;
    const settled = { interrupted, branches: 0, cacheRefresh: refresh, live };
    return { site: 'learn', operations: engine.operations, engine: settled };
  });
  await page.goto(server.loginUrl);
  await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
  return { page, context, engine, rpc };
}
const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);

describe('every place that says it stopped halfway', () => {
  test('History: a rollback whose outcome is unknown turns into its own result once it is finished', async () => {
    const { page, context, engine, rpc } = await open();
    await routeHistory(page);
    let now = operation();
    await rpc('channels.rollback', () => now);
    await rpc('operations.get', () => now);
    engine.commits = [commit({ kind: 'rollback_full' })];
    engine.onRecover = () => {
      const result = { state: 'done', siteRelease: 'sr_9', generation: 9, previousSiteRelease: null };
      now = operation({ state: 'succeeded', finishedAt: LATER, result });
      engine.operations = [now];
    };
    await go(page, `#/sites/learn/history/sr_${'3'.padStart(32, '0')}`);
    await page.getByTestId('make-live-button').click();
    await page.getByTestId('make-live-confirm').click();
    const result = page.getByTestId('live-change-result');
    await result.getByTestId('recover-button').waitFor();
    assert.equal(await result.getAttribute('data-state'), 'unknown');
    assert.doesNotMatch(await result.innerText(), /operation recover/, 'no command where the button does it');
    await result.getByTestId('recover-button').click();
    const named = page.getByTestId('recover-goes-live');
    assert.match(await named.innerText(), /^An earlier version made live again \(started/);
    await page.getByTestId('recover-confirm-button').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor();
    assert.match(await page.getByTestId('live-change-result').innerText(), /^Version 9 is live: version 3 is back/);
    const onResult = () => document.activeElement?.getAttribute('data-testid') === 'live-change-result';
    await page.waitForFunction(onResult, null, { timeout: 5_000 });
    assert.equal(engine.sent, 1);
    await context.close();
  });

  test('Code: a release that got no answer is not said to be refused, and is finished in its slot', async () => {
    const { page, context, engine } = await open();
    const live = { siteRelease: 'sr_1', codeRelease: 'cd_1', sourceRevision: null, committedAt: AT, kind: 'init' };
    const view = { available: true, live, pending: null, lastAttempt: null, lastDeploy: null, rollbackTarget: null };
    const rest = { previewOnOtherCode: false, rollbackTo: null, liveIsRollback: false, mode: 'manual', pages: null };
    const back = { siteRelease: 'sr_0', codeRelease: 'cd_0', sourceRevision: null, createdAt: AT };
    const lost = { state: 'commit_unknown', code: 'PUBLISH_COMMIT_UNKNOWN', message: 'run recover()', delivery: null };
    const run = { kind: 'rollback', startedAt: AT, finishedAt: LATER, result: lost };
    let ran = null;
    await page.route('**/api/sites/learn/code-rollout', (route) =>
      route.fulfill({ json: { ...view, ...rest, rollbackTarget: back, run: ran } }),
    );
    await page.route('**/api/sites/learn/code-rollout/rollback', (route) => {
      ran = run;
      return route.fulfill({ status: 202, json: run });
    });
    engine.commits = [commit({ kind: 'rollback_full' })];
    await go(page, '#/sites/learn/code');
    await page.getByRole('button', { name: /Make .*live again…|Make previous code live/ }).click();
    await page.getByTestId('rollback-confirm').click();
    const slot = page.locator('.code-slot[data-tone="unknown"]');
    await slot.waitFor();
    assert.match(await slot.innerText(), /Not known yet whether live changed/);
    assert.doesNotMatch(await slot.innerText(), /refused/);
    engine.settlesAs = 'failed';
    await slot.getByTestId('recover-button').click();
    await page.getByTestId('recover-confirm-button').click();
    const outcome = page.locator('.code-slot').getByTestId('recover-result');
    await outcome.waitFor();
    assert.match(await outcome.innerText(), /^Finished: it did not go live\. Live is version 8\./);
    await context.close();
  });

  test('Pages: a preview update that got no answer is finished without a question, for live cannot change', async () => {
    const { page, context, engine } = await open();
    const result = { state: 'commit_unknown', siteRelease: null, generation: null, inputs: null, warnings: [] };
    const times = { startedAt: AT, finishedAt: LATER };
    const job = {
      id: 'job_preview',
      site: 'learn',
      kind: 'preview',
      sources: [],
      pages: null,
      state: 'failed',
      stage: null,
      cancellable: false,
      ...times,
      code: 'PUBLISH_COMMIT_UNKNOWN',
      message: 'CAS outcome still unknown',
      steps: [],
      result,
    };
    const lastAttempt = { at: LATER, outcome: 'failed', step: null, code: job.code, message: 'x', release: null };
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: [job] } }));
    await page.route('**/api/sites/learn/release', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, lastAttempt: { ...lastAttempt, origin: 'dashboard' } } });
    });
    engine.commits = [commit({ kind: 'preview' })];
    await page.reload();
    const notice = page.getByTestId('attempt-failed');
    await notice.getByTestId('recover-button').click();
    await notice.getByTestId('recover-result').waitFor();
    assert.match(await notice.getByTestId('recover-result').innerText(), /^Finished: the preview was updated\./);
    assert.equal(await page.getByTestId('recover-confirm').count(), 0);
    assert.equal(engine.sent, 1);
    await context.close();
  });

  test('Pages: live this server has no record of: the whole cache is refreshed, if there is one', async () => {
    const { page, context, engine } = await open();
    let state = 'unknown';
    let cachePurgeToken = 'variable';
    await page.route('**/api/sites/learn', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), cachePurgeToken } });
    });
    await page.route('**/api/sites/learn/release', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const delivery = { operation: null, state, pending: 0, pendingAll: 0, lastError: null, finalDueAt: null };
      await route.fulfill({ response, json: { ...body, live: { ...body.live, delivery } } });
    });
    await page.reload();
    const note = page.locator('[data-testid="live-delivery"][data-delivery="unknown"]');
    await note.getByTestId('recover-button').waitFor();
    assert.equal(await page.getByTestId('live-cache').innerText(), 'Cache update not confirmed');
    assert.match(await note.innerText(), /Finishing clears every page from the cache once\./);
    engine.cacheRefresh = { state: 'done', processed: 2, pending: 0, held: 0, reason: null };
    engine.onRecover = () => (state = 'complete');
    await note.getByTestId('recover-button').click();
    await page.getByTestId('live-delivery-finished').waitFor();
    assert.match(await page.getByTestId('live-delivery-finished').innerText(), /^Cache update complete\./);
    const onNote = () => document.activeElement?.getAttribute('data-testid') === 'live-delivery-finished';
    await page.waitForFunction(onNote, null, { timeout: 5_000 });

    state = 'unknown';
    cachePurgeToken = 'none';
    await page.reload();
    await note.waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByTestId('recover-button').count(), 0, 'without a cache there is nothing to finish');
    await context.close();
  });

  test('Storage: a reset whose process is gone says so, and is closed with what to do next', async () => {
    const { page, context, engine, rpc } = await open();
    let now = operation({ kind: 'site.reset-storage', state: 'running', abandoned: true });
    await rpc('sites.resetStorage', () => now);
    await rpc('operations.get', () => now);
    engine.onRecover = () => {
      const error = { code: 'RESET_STORAGE_INTERRUPTED', message: 'The storage reset stopped before it ended.' };
      now = operation({ kind: 'site.reset-storage', state: 'failed', finishedAt: LATER, error });
      engine.operations = [now];
    };
    await go(page, '#/sites/learn/settings/storage');
    await page.getByRole('button', { name: 'Reset storage…' }).click();
    await page.locator('#reset-storage-confirm').fill('learn');
    await page.getByRole('button', { name: 'Delete storage and reset' }).click();
    const row = page.getByTestId('reset-storage-operation');
    await row.getByText('Stopped halfway').waitFor();
    await row.getByTestId('recover-button').click();
    await row.getByTestId('recover-result').waitFor();
    assert.match(
      await row.getByTestId('recover-result').innerText(),
      /it did not go through\. The storage reset stopped/,
    );
    assert.equal(await row.getByText('Failed', { exact: true }).count(), 1);
    assert.equal(await row.getByTestId('recover-button').count(), 0);
    await context.close();
  });
});
