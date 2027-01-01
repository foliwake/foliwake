// The Code screen (code rollout through preview) in a real browser against a real
// `foliwake admin`, engine and local SeaweedFS: one story per state, no contradictory or stale lines.
//   nothing waiting → code waiting (manual) → auto release held → after Release (transient line, gone after
//   Refresh or reload, never beside new waiting code).
// FOLIWAKE_SCREENSHOT_DIR: desktop and mobile screenshots of each state.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { commitCode } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { CLI, signInBrowser, startAdmin } from '../admin/helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;
const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR;

describe('admin Code screen states (SeaweedFS, browser)', { skip }, () => {
  let project;
  let admin;
  let browser;
  const errors = [];
  const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20' };
  const cli = (...args) => {
    const done = spawnSync(process.execPath, [CLI, ...args, '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env });
    return { status: done.status, json: JSON.parse(done.stdout || 'null') };
  };
  const newCode = (marker) => {
    const codeRoot = project.site('a').codeRoot;
    execFileSync('sh', ['-c', 'printf "\\n/* %s */\\n" "$1" >> "$2"', 'sh', marker, path.join(codeRoot, 'styles', 'styles.css')]);
    return commitCode(codeRoot, marker);
  };
  const setMode = async (mode) => {
    const raw = JSON.parse(await readFile(project.file, 'utf8'));
    raw.sites[0].codeRelease = mode;
    await writeFile(project.file, JSON.stringify(raw, null, 2));
  };

  async function open(width = 1280, height = 1000) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d)/.test(m.text()) && errors.push(m.text()));
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/#/sites/a/code`);
    await page.getByTestId('live-card').getByTestId('live-commit').waitFor();
    return { page, context };
  }

  async function shoot(name) {
    if (!SHOTS) return;
    for (const [suffix, width, height] of [['desktop', 1280, 1000], ['mobile', 390, 844]]) {
      const { page, context } = await open(width, height);
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(SHOTS, `frontend-${name}-${suffix}.png`), fullPage: true });
      await context.close();
    }
  }

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    assert.equal(spawnSync(process.execPath, [CLI, 'publish', 'help', '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env }).status, 0);
    // A branch preview the engine knows.
    const branchSha = newCode('a branch');
    assert.equal(cli('branch', 'update', 'feature-x', '--rev', branchSha, '--sequence', '1').status, 0);
    // An automatic release of a push to main: the "nothing waiting" state has a last deploy.
    assert.equal(cli('code', 'deploy', '--rev', newCode('released automatically'), '--sequence', '100').json.result, 'released');
    admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await admin?.stop();
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
  });

  test('nothing waiting: Live with its commit and how it got there, no waiting release, the last push, branch previews', async () => {
    const { page, context } = await open();
    const live = page.getByTestId('live-card');
    assert.match(await live.getByTestId('live-since').innerText(), /Released automatically after a push/);
    assert.ok(await page.getByTestId('code-release').getByLabel('Releases automatically').isChecked());
    assert.equal(await page.getByTestId('next-release').count(), 0);
    assert.match(await page.getByTestId('automation-last').innerText(), /Last push: [0-9a-f]{7} released/);
    await page.getByTestId('frontend-setup').locator('summary').click(); // branch previews are under Developers
    const branches = page.getByTestId('branch-previews');
    await branches.locator('li[data-branch="feature-x"]').waitFor();
    const text = await page.locator('main').innerText();
    for (const stale of [/Unknown/, /does not read CI/, /foliwake branch list/, /Publishing is refused/, /Differs from live/]) assert.doesNotMatch(text, stale);
    // Make previous code live… is confirmed and names where it goes.
    await live.getByTestId('rollback').click();
    const dialog = page.getByTestId('make-live-dialog');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /goes back to the version before: commit [0-9a-f]{7}/);
    await dialog.getByTestId('rollback-changes').waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await context.close();
    await shoot('nothing-waiting');
  });

  test('code waiting (manual): Next release with commit, scope and Release', async () => {
    await setMode('manual');
    const deployed = cli('code', 'deploy', '--rev', newCode('waits for release'), '--sequence', '200');
    assert.equal(deployed.json.result, 'prepared');
    const { page, context } = await open();
    const next = page.getByTestId('next-release');
    await next.waitFor();
    assert.match(await next.getByTestId('new-code-scope').innerText(), /^(The 1 page|All \d+ pages) built without problems\.$/);
    assert.equal(await next.getByTestId('next-held').count(), 0);
    assert.ok(await page.getByTestId('release').isEnabled());
    assert.match(await next.getByTestId('next-commit').innerText(), /^[0-9a-f]{7}$/);
    assert.ok(await page.getByTestId('code-release').getByLabel('Waits for Release').isChecked());
    assert.equal(await page.getByTestId('preview-other-code').count(), 0, 'waiting code is the Next release, not a content-preview warning');
    // Activity lists the CLI's code deploy as core recorded it (operations.list), newest first, with its steps.
    const listed = page.waitForResponse((r) => /\/api\/rpc\/operations\.list\?/.test(r.url()) && r.ok());
    await page.goto(`${admin.origin}/#/sites/a/history/activity`);
    const newest = page.getByTestId('activity-list').locator('[data-kind]').first();
    await newest.waitFor();
    assert.equal(await newest.getAttribute('data-kind'), 'code.deploy');
    assert.equal(await newest.getAttribute('data-state'), 'succeeded');
    assert.match(await newest.innerText(), /^\d\d:\d\d\s+Deployed code/);
    assert.doesNotMatch(await newest.innerText(), /Failed|Running/);
    // A finished deploy shows its steps only under a failure's Details: they reach the dashboard all done.
    const id = await newest.getAttribute('data-operation');
    const operation = (await (await listed).json()).result.data.operations.find((o) => o.id === id);
    const steps = (operation?.steps ?? []).map((s) => s.state);
    assert.ok(steps.length > 0 && steps.every((s) => s === 'succeeded' || s === 'skipped'), `steps: ${steps.join(', ')}`);
    await context.close();
    await shoot('code-waiting');
  });

  test('auto release held: the reason is on Next release; no old run result is shown', async () => {
    await setMode('auto');
    const held = cli('code', 'deploy', '--rev', newCode('held release'), '--sequence', '50');
    assert.equal(held.json.result, 'prepared');
    assert.equal(held.json.code, 'PUBLISH_SUPERSEDED');
    const { page, context } = await open();
    const next = page.getByTestId('next-release');
    await next.getByTestId('next-held').waitFor();
    assert.match(await next.getByTestId('next-held').innerText(), /Not released automatically: this push is older than the code live runs\./);
    assert.equal(await page.getByTestId('code-release').getByRole('button', { name: 'Save release policy' }).count(), 0, 'no save row until the choice changes');
    assert.equal(await page.getByTestId('rollout-result').count(), 0);
    await context.close();
    await shoot('auto-held');
  });

  test('after Release: a transient success line with Undo, the waiting release goes; after a reload neither shows', async () => {
    const { page, context } = await open();
    // Release is confirmed, like Roll back.
    await page.getByTestId('release').click();
    const confirm = page.getByTestId('release-dialog');
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /Release [0-9a-f]{7}\?/);
    await confirm.getByTestId('release-confirm').click();
    await page.getByTestId('rollout-result').filter({ hasText: /[0-9a-f]{7} is live/ }).waitFor({ timeout: 60_000 });
    await page.getByTestId('rollout-undo').waitFor();
    await page.getByTestId('next-release').waitFor({ state: 'detached' });
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, 'frontend-after-release-desktop.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(SHOTS, 'frontend-after-release-mobile.png'), fullPage: true });
    }
    assert.match(await page.getByTestId('automation-last').innerText(), /held .*, then released by hand/);
    // Another deploy meanwhile (new code waits): after a reload the old result is not shown beside it.
    await setMode('manual');
    assert.equal(cli('code', 'deploy', '--rev', newCode('deployed after the release'), '--sequence', '400').json.result, 'prepared');
    await page.reload();
    await page.getByTestId('live-card').getByTestId('live-commit').waitFor();
    await page.getByTestId('next-release').waitFor();
    assert.equal(await page.getByTestId('rollout-result').count(), 0, 'the result of a run is not shown again');
    await context.close();
    assert.deepEqual(errors, []);
  });
});
