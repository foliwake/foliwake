// Sources → a source's drawer → «Pause…» in a real browser against a REAL `foliwake admin`: the owner
// confirms, the source shows «Paused», «Update preview» on Pages names it as skipped, and «Resume…» switches
// it back (core sources.disable / sources.enable). A source whose update failed before it was ever fetched
// offers «Pause this source» under its row; the add-source form starts from the plugin's defaults with its
// optional settings folded away. System Chrome via playwright-core.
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

test('the owner pauses a source after confirming, sees it skipped, and resumes it again', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await signInBrowser(page, admin);
  // «Update preview» lives on Pages: no note there while every source is enabled.
  await page.goto(`${admin.origin}/#/sites/alpha/pages`);
  await page.getByTestId('path-strip').waitFor();
  assert.equal(await page.getByTestId('disabled-sources-note').count(), 0, 'no note while every source is enabled');
  await page.goto(`${admin.origin}/#/sites/alpha/sources/docs`);
  const drawer = page.locator('[data-testid="source-drawer"][data-source="docs"]');
  await drawer.waitFor();
  await page.getByTestId('source-switch-docs').click();
  await page.getByTestId('source-switch-dialog').getByText('stay live until someone unpublishes them').waitFor();
  await page.getByTestId('source-switch-dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.equal((await docsEntry()).enabled, undefined, 'cancelled: nothing written');
  await switchDocs(page, 'Pause');
  await drawer.getByTestId('drawer-status-docs').locator('[data-leg="paused"]').getByText('Paused').waitFor();
  assert.equal((await docsEntry()).enabled, false);
  await page.goto(`${admin.origin}/#/sites/alpha/pages`);
  const note = page.getByTestId('disabled-sources-note');
  await note.waitFor();
  assert.match(await note.innerText(), /Skipped \(paused\): Old docs\./);
  await page.goto(`${admin.origin}/#/sites/alpha/sources/docs`);
  await drawer.waitFor();
  await switchDocs(page, 'Resume');
  await page.getByTestId('source-switch-docs').getByText('Pause…').waitFor();
  assert.equal(Object.hasOwn(await docsEntry(), 'enabled'), false, 'enabled again: the flag is removed');
  assert.deepEqual(problems, []);
  await context.close();
});

test('a never-fetched source offers «Pause this source»; its failure shows once and goes once paused', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await signInBrowser(page, admin);
  await page.goto(`${admin.origin}/#/sites/alpha/sources`);
  const card = page.locator('li[data-source="docs"]');
  await card.getByRole('button', { name: 'More for Old docs' }).click();
  await card.getByTestId('source-menu').getByRole('button', { name: 'Update' }).click();
  // This build has no Git transport: the update fails before anything was ever fetched.
  await card.locator('[data-leg="failed"]').waitFor();
  await card.getByTestId('source-attention').waitFor();
  await card.getByTestId('pause-offer-docs').waitFor();
  const shown = await card.innerText();
  assert.doesNotMatch(shown, /Failed · |\(SOURCE_/, 'no machine code in the headline');
  assert.equal(
    (shown.match(/not accepted/g) ?? []).length,
    0,
    'the failed job says it; the issue list does not repeat it',
  );
  await card.getByRole('button', { name: 'Pause this source Old docs' }).click();
  const dialog = page.getByTestId('source-switch-dialog');
  await dialog.getByRole('button', { name: 'Pause source' }).click();
  await dialog.waitFor({ state: 'detached' });
  await card.locator('[data-leg="paused"]').getByText('Paused').waitFor();
  assert.equal((await docsEntry()).enabled, false);
  assert.equal(await card.getByTestId('pause-offer-docs').count(), 0);
  assert.equal(await card.locator('[data-leg="failed"]').count(), 0, "a paused source's old failure is not shown");
  assert.equal(await card.getByTestId('source-attention').count(), 0);
  assert.deepEqual(problems, []);
  await context.close();
});

test('the add-source form starts from the defaults (Branch: main) with optional settings folded away', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await signInBrowser(page, admin);
  await page.goto(`${admin.origin}/#/sites/alpha/sources`);
  await page.getByRole('button', { name: 'Add source' }).click();
  await page.locator('input[name="plugin"][value="git-markdown"]').check();
  assert.equal(await page.locator('[name="sources.(new).settings.branch"]').inputValue(), 'main');
  const more = page.getByTestId('optional-settings');
  assert.equal(await more.getAttribute('open'), null, 'optional settings start folded');
  assert.match(await more.locator('summary').innerText(), /^More settings \(4, optional\)$/);
  assert.equal(await page.getByTestId('optional-credentials').getAttribute('open'), null);
  // The optional Drive images group asks for nothing until it is used.
  const drive = more.locator('fieldset[data-path="sources.(new).settings.driveImages"]');
  await more.locator('summary').click();
  assert.equal(
    await drive.locator('[data-slot="field"] .text-destructive').count(),
    0,
    'no required mark while unused',
  );
  await drive.locator('[name="sources.(new).settings.driveImages.folderId"]').fill('folder-id-0123');
  assert.ok((await drive.locator('.text-destructive').count()) > 0, 'required once used');
  assert.deepEqual(problems, []);
  await context.close();
});
