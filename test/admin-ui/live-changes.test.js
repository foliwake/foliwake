// The dashboard's changes to live in a real browser against a real `foliwake admin`, engine and local
// SeaweedFS: Undo of the last publication, also after a reload, «Make live again…» on History, the live-version guard
// (live changed while the dialog was open: refused, nothing changed), «Take off live…» in the page drawer,
// and the actions shown disabled with the reason to a role that may not.
// FOLIWAKE_SCREENSHOT_DIR: a screenshot of each dialog and result.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createS3Store } from '../../dist/store/index.js';
import { launchBrowser } from '../helpers/browser.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { CLI, signInBrowser, startAdmin } from '../admin/helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false,
);
const skip =
  process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable
    ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1'
    : false;
const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR;

describe('changes to live from the dashboard (SeaweedFS, browser)', { skip, timeout: 600_000 }, () => {
  let project;
  let admin;
  let browser;
  const errors = [];
  const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20' };
  const cli = (...args) => {
    const done = spawnSync(process.execPath, [CLI, ...args, '--config', project.file, '--site', 'a', '--json'], {
      encoding: 'utf8',
      env,
    });
    return { status: done.status, json: JSON.parse(done.stdout || 'null'), stderr: done.stderr };
  };
  const live = () => cli('site', 'status').json.live;
  /** The page IDs live serves now. */
  const livePages = async () => {
    const store = createS3Store(project.site('a').store);
    const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
    const record = await json(`content-releases/${live().content_release}.json`);
    return Object.values(record.entries)
      .map((entry) => entry.page_id)
      .sort();
  };

  async function open(hash) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d)/.test(m.text()) && errors.push(m.text()));
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/${hash}`);
    return { page, context };
  }

  async function shoot(page, name) {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `live-changes-${name}.png`), fullPage: true });
  }

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    assert.equal(cli('publish', 'home', 'questions').status, 0, 'version 2: home and questions');
    assert.equal(cli('preview').status, 0, 'help waits in the preview');
    admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await admin?.stop();
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
    assert.deepEqual(errors, []);
  });

  test('Pages: publish, then Undo makes the version before it live again, after a confirmation', async () => {
    const before = live();
    const { page, context } = await open('#/sites/a/pages');
    await page.locator('tr[data-path="/help"]').getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Publish 1 page', exact: true }).click();
    await page.locator('[data-testid="publish-result"][data-phase="delivered"]').waitFor({ timeout: 60_000 });
    // One Undo, in the Live station, and it is still there after a reload.
    const undo = page.getByTestId('step-live').getByTestId('undo-button');
    await undo.waitFor();
    assert.equal(await page.getByRole('button', { name: /Undo/ }).count(), 1);
    await page.reload();
    await undo.waitFor();
    assert.deepEqual(await livePages(), ['help', 'home', 'questions']);
    await undo.click();
    const dialog = page.getByTestId('make-live-dialog');
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.match(
      await dialog.innerText(),
      new RegExp(`Undo the last publication: make version ${before.generation} live again\\?`),
    );
    // Only Help changes (no shared part, same code): so, and only so, the other pages stay as they are.
    assert.match(
      await dialog.getByTestId('rollback-only-listed').innerText(),
      /^On a\.localhost(:\d+)?, 1 page changes\. Other pages stay as they are\.$/,
    );
    assert.deepEqual(await dialog.locator('li[data-change]').evaluateAll((rows) => rows.map((r) => r.dataset.change)), [
      'removed',
    ]);
    assert.match(
      await dialog.getByTestId('rollback-changes').innerText(),
      /Help \/help[\s\S]*Off[\s\S]*Code\s+Stays as it is/,
    );
    await shoot(page, 'undo-dialog');
    await dialog.getByTestId('make-live-confirm').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
    assert.match(
      await page.getByTestId('live-change-result').innerText(),
      new RegExp(`Version ${before.generation} is live again\\.`),
    );
    assert.equal(await page.getByTestId('publish-result').count(), 0, 'one result at a time');
    await undo.waitFor({ state: 'detached' });
    await shoot(page, 'undo-result');
    assert.equal(live().content_release, before.content_release, 'the content of the version before');
    assert.deepEqual(await livePages(), ['home', 'questions']);
    await context.close();
  });

  test('History: «Make live again…» brings back an earlier version, content and code, naming it', async () => {
    assert.equal(cli('publish', 'help').status, 0);
    const target = live();
    assert.equal(cli('page', 'unpublish', 'help', '--latest-live', '--yes').status, 0);
    const { page, context } = await open(`#/sites/a/history/${target.site_release}`);
    const button = page.getByTestId('make-live-button');
    await button.waitFor();
    await button.click();
    const dialog = page.getByTestId('make-live-dialog');
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.match(await dialog.getByTestId('rollback-changes').innerText(), /Help \/help[\s\S]*Back/);
    assert.equal(
      await dialog.getByTestId('make-live-confirm').innerText(),
      `Make version ${target.generation} live again`,
    );
    assert.match(await dialog.getByTestId('rollback-lead').innerText(), /It becomes version \d+ on a\.localhost/);
    await dialog.getByTestId('rollback-technical').locator('summary').click();
    assert.match(await dialog.getByTestId('rollback-technical').innerText(), /--expect sr_[0-9a-f]{32}/);
    await shoot(page, 'history-dialog');
    await dialog.getByTestId('make-live-confirm').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
    await shoot(page, 'history-result');
    assert.match(
      await page.getByTestId('live-change-result').innerText(),
      new RegExp(`^Version \\d+ is live: version ${target.generation} is back on a\\.localhost`),
    );
    const now = live();
    assert.deepEqual([now.content_release, now.code_release], [target.content_release, target.code_release]);
    assert.notEqual(now.site_release, target.site_release, 'a new version');
    await page.getByTestId('version-panel').waitFor();
    await context.close();
  });

  test('the guard: live changed while the dialog was open, so the rollback is refused and nothing changes', async () => {
    const { page, context } = await open(`#/sites/a/history/${live().parent}`);
    // The screen does not learn it in time; once it does, the question closes by itself (first-steps.test.js).
    await page.route('**/api/sites/a/refs', (route) => route.fulfill({ json: { refs: null, selected: {} } }));
    await page.getByTestId('make-live-button').click();
    const dialog = page.getByTestId('make-live-dialog');
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.equal(cli('page', 'unpublish', 'questions', '--latest-live', '--yes').status, 0, 'live changes meanwhile');
    const changed = live();
    await dialog.getByTestId('make-live-confirm').click();
    const refused = page.locator('[data-testid="live-change-result"][data-state="failed"]');
    await refused.waitFor({ timeout: 60_000 });
    assert.match(await refused.innerText(), /Live not changed\. Live changed since you looked/);
    await shoot(page, 'guard-refused');
    assert.equal(live().site_release, changed.site_release, 'nothing changed');
    await context.close();
  });

  test('Pages: «Take off live…» in the page drawer, after a confirmation', async () => {
    assert.ok((await livePages()).includes('home'));
    const { page, context } = await open('#/sites/a/pages/home');
    const drawer = page.getByTestId('page-drawer');
    await drawer.getByRole('button', { name: 'Take off live…' }).click();
    const dialog = page.getByTestId('unpublish-dialog');
    await dialog.waitFor();
    assert.match(await dialog.getByTestId('unpublish-what').innerText(), /^\/ stops answering on a\.localhost(:\d+)?:/);
    await shoot(page, 'unpublish-dialog');
    await dialog.getByTestId('unpublish-confirm').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
    assert.match(await page.getByTestId('live-change-result').innerText(), /“Welcome” is off live\./);
    await shoot(page, 'unpublish-result');
    assert.equal((await livePages()).includes('home'), false);
    await context.close();
  });

  test('a role that may not: the actions are shown disabled, with the reason', async () => {
    const { page, context } = await open('#/sites/a/history');
    const denied = {
      site: 'a',
      installation: false,
      role: 'developer',
      live: false,
      actions: { read: true, preview: true, 'publish.live': false, 'release.rollback': false },
    };
    await page.route('**/api/rpc/sites.access*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ result: { data: denied } }),
      }),
    );
    const target = live().parent;
    await page.goto(`${admin.origin}/#/sites/a/history/${target}`);
    await page.reload();
    const button = page.getByTestId('make-live-button');
    await button.waitFor();
    assert.equal(await button.isDisabled(), true);
    assert.match(
      await page.getByTestId('make-live-note').innerText(),
      /^Your role may not make an earlier version live/,
    );
    await shoot(page, 'role-history');
    await page.goto(`${admin.origin}/#/sites/a/pages/help`);
    const offer = page.getByTestId('take-off-live');
    await offer.waitFor();
    assert.equal(await offer.getByRole('button').isDisabled(), true);
    assert.match(await offer.getByTestId('take-off-live-reason').innerText(), /^Your role may not change live/);
    await context.close();
  });
});
