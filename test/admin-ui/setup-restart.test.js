import '../isolate-ledger.js';
// Setup preview across an admin restart:
// with the setup page OPEN, the REAL admin process is killed while the setup's preview job runs
// (its content source never answers: test/admin/fixtures/hanging-plugin). The open tab must stop
// claiming "Running" (no answer from the admin), and after signing in to the restarted admin the
// durable draft reports the preview as interrupted, never as succeeded. The page is never reloaded
// as a recovery mechanism. A job the admin no longer knows (404, process-local state lost) is shown
// as "Outcome unknown", reconciled from the draft and the release. SeaweedFS: one fresh test bucket.
import assert from 'node:assert/strict';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { installAdminPlugins, folderSite, signIn, startAdmin, tempProject, writeConfig, signInBrowser } from '../admin/helpers.js';
import { REPO, commitCode, gitInit } from '../publish/helpers.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';

const s3 = await s3Environment();

describe('setup preview across an admin restart (real admin, SeaweedFS)', { skip: s3.skip || s3.unreachable || false }, () => {
  let project;
  let bucket;
  let registry;
  let admin;
  let browser;
  const env = () => ({ FOLIWAKE_PLUGINS: registry, FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: '120000' });

  before(async () => {
    project = await tempProject(['existing', 'slow']);
    registry = await installAdminPlugins(project.dir);
    const code = path.join(project.dir, 'code-slow');
    for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(code, sub), { recursive: true });
    gitInit(code);
    commitCode(code, 'slow site code');
    bucket = await createTestBucket(s3);
    await writeConfig(project.file, { version: 1, sites: [folderSite('existing')] });
    admin = await startAdmin(project.file, { env: env() });
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await admin?.stop();
    await bucket?.cleanup();
    if (project) await rm(project.dir, { recursive: true, force: true });
  });

  test('the open tab never keeps showing Running; the restarted admin reports the preview as interrupted', async () => {
    // A finalized setup with prepared storage, through the API (the setup page itself is tested elsewhere).
    const client = await signIn(admin);
    const configRevision = (await client.get('/api/project')).json.revision;
    const { json: draft } = await client.post('/api/drafts', {
      name: 'Slow site',
      stage: 'preview',
      site: {
        id: 'slow',
        code: { root: './code-slow', repository: null },
        sources: [{ id: 'slow', plugin: 'fixture-hang', owns: ['/'], settings: { marker: './slow-marker.txt' } }],
        storage: { endpoint: bucket.config.endpoint, bucket: bucket.bucket },
        stateDir: './state-slow',
        liveHosts: ['slow.localhost'],
        previewBaseHost: 'preview.slow.localhost',
      },
    });
    const finalized = await client.post(`/api/drafts/${draft.id}/finalize`, { revision: draft.revision, configRevision });
    assert.equal(finalized.status, 200, finalized.text);
    const initialized = await client.post('/api/sites/slow/initialize');
    assert.equal(initialized.status, 200, initialized.text);

    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Overview', exact: true }).waitFor();
    await page.evaluate((id) => (window.location.hash = `#/setup/${id}`), draft.id);
    const setup = page.getByTestId('setup-page');
    await setup.getByRole('heading', { level: 2, name: 'Preview' }).waitFor();
    await setup.getByRole('button', { name: 'Prepare preview' }).click();
    const progress = setup.getByTestId('setup-progress');
    await setup.locator('[data-testid="setup-progress"][data-state="running"]').waitFor();
    assert.match(await progress.innerText(), /Running/);

    // The admin process dies while the job runs (no graceful end). The open tab is NOT reloaded.
    admin.child.kill('SIGKILL');
    await admin.stop();
    await setup.locator('[data-testid="setup-progress"][data-state="unreachable"]').waitFor({ timeout: 10000 });
    const text = await progress.innerText();
    assert.doesNotMatch(text, /Running/, 'an unanswered poll is never shown as running');
    assert.match(text, /No answer from the admin/);
    assert.equal(await setup.getByTestId('setup-finish').isDisabled(), true, 'nothing is offered as finished');

    // The restarted admin (a new process: sessions are in memory, so sign in again). The draft is durable.
    admin = await startAdmin(project.file, { env: env() });
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Overview', exact: true }).waitFor();
    await page.evaluate((id) => (window.location.hash = `#/setup/${id}`), draft.id);
    await setup.getByRole('heading', { level: 2, name: 'Preview' }).waitFor();
    await setup.getByText('Interrupted.').waitFor();
    assert.equal(await setup.locator('[data-testid="setup-progress"][data-state="running"]').count(), 0, 'not running after the restart');
    assert.equal(await setup.getByRole('button', { name: 'Prepare preview' }).isDisabled(), false, 'it can be prepared again');
    const after = await (await signIn(admin)).get(`/api/drafts/${draft.id}`);
    assert.equal(after.json.operation, null);
    assert.equal(after.json.lastOperation.kind, 'preview');
    assert.equal(after.json.lastOperation.outcome, 'interrupted');

    // A job the admin no longer knows (404: process-local state lost while the session survives):
    // "Outcome unknown", reconciled from the draft (re-read) and the release; never "Running".
    let draftReads = 0;
    let jobReads = 0;
    await page.route(`**/api/drafts/${draft.id}`, async (route) => {
      draftReads += 1;
      const response = await route.fetch();
      const body = await response.json();
      if (draftReads === 1) body.operation = { kind: 'preview', startedAt: new Date().toISOString(), siteId: 'slow', jobId: 'job-lost', state: 'running' };
      await route.fulfill({ response, json: body });
    });
    await page.route('**/api/sites/slow/operations/job-lost', async (route) => {
      jobReads += 1;
      if (jobReads === 1) {
        return route.fulfill({ json: { id: 'job-lost', site: 'slow', kind: 'preview', sources: [], pages: null, state: 'running', stage: 'preparing', cancellable: false, startedAt: new Date().toISOString(), finishedAt: null, code: null, message: 'Preparing', progress: [], result: null } });
      }
      return route.fulfill({ status: 404, json: { error: { code: 'JOB_UNKNOWN', message: 'Unknown job.' } } });
    });
    await page.evaluate(() => (window.location.hash = '#/sites/existing/pages'));
    await page.getByRole('heading', { level: 1, name: 'Pages', exact: true }).waitFor();
    await page.evaluate((id) => (window.location.hash = `#/setup/${id}`), draft.id);
    await setup.locator('[data-testid="setup-progress"][data-state="lost"]').waitFor({ timeout: 10000 });
    assert.doesNotMatch(await progress.innerText(), /Running/);
    assert.match(await progress.innerText(), /Outcome unknown/);
    await page.waitForTimeout(2500);
    assert.ok(jobReads <= 3, `the lost job is not polled forever (${jobReads} reads)`);
    assert.ok(draftReads >= 2, 'the durable draft was read again');
    assert.deepEqual(errors, []);
    await context.close();
  });
});
