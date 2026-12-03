// Settings › Media › Images against a REAL `foliwake admin` (like
// real-server.test.js, without a store): choose who resizes images, the media
// address is checked in the browser and by the server, the file gains or loses
// `media`, and a stale draft is refused as a conflict.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { folderSite, signIn, startAdmin, tempProject, writeConfig, signInBrowser } from '../admin/helpers.js';

let project;
let admin;
let browser;
const console = [];

before(async () => {
  project = await tempProject(['alpha']);
  await writeConfig(project.file, { version: 1, sites: [folderSite('alpha')] });
  admin = await startAdmin(project.file);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

const readConfig = async () => JSON.parse(await readFile(project.file, 'utf8'));

async function openImages() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !(/status of (409|422)/.test(m.text()) && m.location().url.includes('/api/'))) console.push(m.text());
  });
  page.on('pageerror', (e) => console.push(e.message));
  await signInBrowser(page, admin);
  await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
  await page.evaluate(() => (window.location.hash = '#/sites/alpha/settings/media'));
  const form = page.getByTestId('media-images');
  await form.waitFor();
  return { page, context, form };
}

test('Images: Foliwake by default; the CDN choice needs an https media address; saving writes `media`, choosing Foliwake removes it', async () => {
  const { page, context, form } = await openImages();
  assert.ok(await form.getByLabel('Resized by Foliwake (default)').isChecked());
  assert.equal(await form.getByLabel('Media address').count(), 0, 'no address field for the default');

  await form.getByLabel('Resized by a CDN (Cloudflare Images)').check();
  await form.getByLabel('Media address').waitFor();
  assert.match(await form.getByTestId('media-quota').innerText(), /5,000 unique transformations a month/);
  await form.getByRole('button', { name: 'Save changes' }).click();
  await form.getByText('Enter the media address the CDN serves').waitFor();
  await form.getByLabel('Media address').fill('http://media.example.com');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await form.getByText('The media address must start with https://.').waitFor();
  await form.getByLabel('Media address').fill('https://media.example.com/images');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await form.getByText(/a path prefix is not supported/).waitFor();
  assert.equal((await readConfig()).sites[0].media, undefined, 'nothing was written');

  await form.getByLabel('Media address').fill('https://media.example.com');
  await form.getByRole('button', { name: 'Save changes' }).click();
  const notice = page.getByTestId('saved-notice').first();
  await notice.waitFor();
  assert.match(await notice.innerText(), /Prepare pages again/);
  assert.deepEqual((await readConfig()).sites[0].media, { resize: 'cdn', cdnBase: 'https://media.example.com' });
  await page.getByTestId('media-images').getByText('Resized by a CDN', { exact: true }).waitFor();
  if (process.env.FOLIWAKE_SCREENSHOT_DIR) await page.getByTestId('media-images').screenshot({ path: path.join(process.env.FOLIWAKE_SCREENSHOT_DIR, 'settings-media-images.png') });

  await page.getByTestId('media-images').getByLabel('Resized by Foliwake (default)').check();
  await page.getByTestId('media-images').getByRole('button', { name: 'Save changes' }).click();
  await page.getByTestId('media-images').getByText('Resized by Foliwake', { exact: true }).waitFor();
  assert.equal(Object.hasOwn((await readConfig()).sites[0], 'media'), false, 'the default is the absent key');
  await context.close();
});

test('Images: the server refuses what the browser lets through, and a stale draft is a conflict', async () => {
  const { page, context, form } = await openImages();
  await form.getByLabel('Resized by a CDN (Cloudflare Images)').check();
  await form.getByLabel('Media address').fill('https://media.example.com');
  // An external edit after the form was loaded: the save must not overwrite it.
  const config = await readConfig();
  config.sites[0].previewTokenEnv = 'ALPHA_PREVIEW_TOKEN';
  await writeConfig(project.file, config);
  await form.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText(/changed (since|after)|conflict|newer/i).first().waitFor();
  const after = await readConfig();
  assert.equal(after.sites[0].media, undefined);
  assert.equal(after.sites[0].previewTokenEnv, 'ALPHA_PREVIEW_TOKEN');
  await context.close();

  // The server's own rule (the loader), sent past the browser's check.
  const client = await signIn(admin);
  const v = await client.post('/api/config/validate', { siteId: 'alpha', site: { ...after.sites[0], media: { resize: 'cdn', cdnBase: 'https://user:pw@media.example.com' } } });
  assert.equal(v.json.valid, false);
  assert.match(v.json.fields['media.cdnBase'], /credentials/);
});

test('Images: a `media.loading` written in the file survives either resize choice', async () => {
  const config = await readConfig();
  config.sites[0].media = { loading: 'eager' };
  await writeConfig(project.file, config);
  const { page, context, form } = await openImages();
  await form.getByLabel('Resized by a CDN (Cloudflare Images)').check();
  await form.getByLabel('Media address').fill('https://media.example.com');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await page.getByTestId('media-images').getByText('Resized by a CDN', { exact: true }).waitFor();
  assert.deepEqual((await readConfig()).sites[0].media, { resize: 'cdn', cdnBase: 'https://media.example.com', loading: 'eager' });
  await page.getByTestId('media-images').getByLabel('Resized by Foliwake (default)').check();
  await page.getByTestId('media-images').getByRole('button', { name: 'Save changes' }).click();
  await page.getByTestId('media-images').getByText('Resized by Foliwake', { exact: true }).waitFor();
  assert.deepEqual((await readConfig()).sites[0].media, { loading: 'eager' });
  await context.close();
});

test('no console errors', () => {
  assert.deepEqual(console, []);
});
