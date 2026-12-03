// Sources → a source's drawer → «Disable source…» in a real browser against a REAL `foliwake admin`: the
// owner confirms, the source shows «Disabled», «Update preview» names it as skipped, and «Enable source…»
// switches it back (core sources.disable / sources.enable). System Chrome via playwright-core.
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { folderSite, signInBrowser, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';

const docs = {
  id: 'docs',
  plugin: 'git-markdown',
  displayName: 'Old docs',
  owns: ['/docs'],
  settings: { repository: 'https://github.com/acme/docs', branch: 'main' },
};
let project;
let admin;
let browser;
const problems = [];

before(async () => {
  project = await tempProject(['alpha']);
  const site = folderSite('alpha');
  site.sources[0].owns = ['=/', '/help'];
  site.sources.push(docs);
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18492, previewPort: 18493 }, sites: [site] });
  admin = await startAdmin(project.file);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

const docsEntry = async () => JSON.parse(await readFile(project.file, 'utf8')).sites[0].sources[1];

async function switchDocs(page, verb) {
  await page.getByTestId('source-switch-docs').click();
  const dialog = page.getByTestId('source-switch-dialog');
  await dialog.getByRole('button', { name: `${verb} source` }).click();
  await dialog.waitFor({ state: 'detached' });
}

test('the owner disables a source after confirming, sees it skipped, and enables it again', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await signInBrowser(page, admin);
  await page.goto(`${admin.origin}/#/sites/alpha/sources/docs`);
  const drawer = page.locator('[data-testid="source-drawer"][data-source="docs"]');
  await drawer.waitFor();
  assert.equal(await page.getByTestId('disabled-sources-note').count(), 0, 'no note while every source is enabled');
  await page.getByTestId('source-switch-docs').click();
  await page.getByTestId('source-switch-dialog').getByText('stay live until someone unpublishes them').waitFor();
  await page.getByTestId('source-switch-dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.equal((await docsEntry()).enabled, undefined, 'cancelled: nothing written');
  await switchDocs(page, 'Disable');
  await drawer.getByTestId('source-disabled-docs').waitFor();
  assert.equal((await docsEntry()).enabled, false);
  assert.match(await page.getByTestId('disabled-sources-note').innerText(), /Skipped \(disabled\): Old docs\./);
  await switchDocs(page, 'Enable');
  await page.getByTestId('source-switch-docs').getByText('Disable source…').waitFor();
  assert.equal(Object.hasOwn(await docsEntry(), 'enabled'), false, 'enabled again: the flag is removed');
  assert.deepEqual(problems, []);
  await context.close();
});
