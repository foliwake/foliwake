// Settings → «Preview token» in a real browser against a REAL `foliwake admin`: the owner asks, confirms,
// and sees the token once with a copy button (core sites.previewToken, audited there). System Chrome via
// playwright-core, like the other browser tests.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { folderSite, signIn, signInBrowser, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';

const TOKEN = 'alpha-preview-token-for-the-admin-ui-0123456789';
let project;
let admin;
let browser;
const problems = [];

before(async () => {
  project = await tempProject(['alpha']);
  const site = folderSite('alpha', { previewTokenEnv: 'ALPHA__PREVIEW_TOKEN' });
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18490, previewPort: 18491 }, sites: [site] });
  admin = await startAdmin(project.file, { env: { ALPHA__PREVIEW_TOKEN: TOKEN } });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

test('the owner confirms, then sees the token once', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await signInBrowser(page, admin);
  await page.goto(`${admin.origin}/#/sites/alpha/settings`);
  const section = page.getByTestId('preview-token');
  await section.getByRole('button', { name: 'Show preview token…' }).click();
  const dialog = page.getByTestId('preview-token-dialog');
  await dialog.getByText('Showing it is recorded with your account').waitFor();
  assert.equal(await dialog.getByTestId('preview-token-value').count(), 0, 'nothing is shown before the confirmation');
  await dialog.getByRole('button', { name: 'Show token' }).click();
  await dialog.getByTestId('preview-token-value').getByText(TOKEN).waitFor();
  await dialog.getByRole('button', { name: 'Copy preview token' }).waitFor();
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.getByText(TOKEN).count(), 0, 'closed: the token is no longer on the page');
  assert.deepEqual(problems, []);
  await context.close();
});

test('the procedure is a mutation: a GET does not answer the token', async () => {
  const owner = await signIn(admin);
  const viaGet = await owner.get(`/api/rpc/sites.previewToken?input=${encodeURIComponent('{"site":"alpha"}')}`);
  assert.notEqual(viaGet.status, 200);
  assert.ok(!viaGet.text.includes(TOKEN));
  const viaPost = await owner.post('/api/rpc/sites.previewToken', { site: 'alpha' });
  assert.equal(viaPost.status, 200, viaPost.text);
  assert.equal(viaPost.json.result.data.token, TOKEN);
});
