// Managed site addresses in the dashboard against a REAL `foliwake admin`:
// create a site
// without typing hosts, edit to a custom live domain and reset to managed,
// change the installation domains with a before/after impact and an explicit
// confirmation, failed saves leave the file untouched, and everything
// survives an admin restart. Screenshots go to FOLIWAKE_SCREENSHOT_DIR when set.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { folderSite, signIn as apiSignIn, startAdmin, tempProject, writeConfig, signInBrowser } from '../admin/helpers.js';
import { setupSite } from './setup-helpers.js';

const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR ?? null;
const ADDRESSES = { liveDomain: 'live.foliwake.test', previewDomain: 'preview.foliwake.test', scheme: 'https' };

let project;
let admin;
let browser;

before(async () => {
  project = await tempProject(['ultra', 'gadget', 'legacy']);
  const managedSite = (id) => {
    const s = folderSite(id);
    delete s.liveHosts;
    delete s.previewBaseHost;
    return s;
  };
  await writeConfig(project.file, {
    version: 1,
    listeners: { livePort: 18080, previewPort: 18081 },
    addresses: ADDRESSES,
    sites: [managedSite('ultra'), folderSite('legacy', { liveHosts: ['legacy.example.test'], previewBaseHost: 'preview.legacy.example.test' })],
  });
  admin = await startAdmin(project.file);
  browser = await launchBrowser();
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

const readConfig = async () => JSON.parse(await readFile(project.file, 'utf8'));
async function untilConfig(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate(await readConfig())) {
    if (Date.now() > deadline) throw new Error('the configuration file did not change as expected');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

async function openPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signInBrowser(page, admin);
  await page.getByRole('heading', { level: 1 }).first().waitFor();
  return { page, context, errors };
}

const text = (page, testId) => page.getByTestId(testId).first().innerText();
async function waitText(page, testId, expected) {
  await page.waitForFunction(([id, want]) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.includes(want), [testId, expected]);
}

describe('managed site addresses in the dashboard', () => {
  test('create: a site gets generated live / preview / branch addresses without typing hosts', async () => {
    const { page, context, errors } = await openPage();
    // The setup page (Website step) shows the server-resolved addresses for the typed ID.
    await page.getByTestId('site-switcher').click();
    await page.getByRole('button', { name: 'Add site' }).click();
    const setup = page.getByTestId('setup-page');
    await setup.getByLabel('Site name').fill('Gadget');
    assert.equal(await setup.getByLabel('Site ID').inputValue(), 'gadget');
    await waitText(page, 'generated-live', 'https://gadget--default.live.foliwake.test');
    assert.equal(await text(page, 'generated-preview'), 'https://gadget.preview.foliwake.test');
    assert.equal(await text(page, 'generated-branch'), 'https://feature-hero--gadget--default.preview.foliwake.test/');
    assert.equal(await setup.getByLabel(/^Live hosts/).count(), 0, 'no duplicate editable host field');
    assert.equal(await setup.getByLabel(/^Preview host/).count(), 0, 'no duplicate editable host field');
    await shot(page, '01-create-generated');
    await setup.getByRole('button', { name: 'Cancel setup' }).click();
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    await setupSite(page, { name: 'Gadget', content: './content-gadget', code: './code-gadget', endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-admin-gadget', stateDir: './state-gadget' });
    await shot(page, '02-create-review');
    const gadget = (await readConfig()).sites.find((s) => s.id === 'gadget');
    assert.equal(gadget.liveHosts, undefined);
    assert.equal(gadget.previewBaseHost, undefined);
    assert.deepEqual(errors, []);
    await context.close();
  });

  test('edit: custom live domain with managed preview, then reset to managed', async () => {
    const { page, context, errors } = await openPage();
    await go(page, '#/sites/ultra/settings/addresses');
    await waitText(page, 'generated-live', 'https://ultra--default.live.foliwake.test');
    assert.equal(await text(page, 'generated-preview'), 'https://ultra.preview.foliwake.test');
    await shot(page, '03-edit-managed');
    await page.getByTestId('address-advanced').locator('summary').click();
    await page.getByLabel('Custom live hosts').fill('www.ultra.test');
    await page.getByLabel('Public live address override').fill('https://www.ultra.test');
    await waitText(page, 'generated-live', 'https://www.ultra.test');
    assert.equal(await text(page, 'generated-preview'), 'https://ultra.preview.foliwake.test', 'preview stays managed');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    await untilConfig((c) => c.sites.find((s) => s.id === 'ultra').liveHosts !== undefined);
    await page.getByTestId('saved-notice').first().waitFor();
    let ultra = (await readConfig()).sites.find((s) => s.id === 'ultra');
    assert.deepEqual(ultra.liveHosts, ['www.ultra.test']);
    assert.equal(ultra.liveUrl, 'https://www.ultra.test');
    assert.equal(ultra.previewBaseHost, undefined);
    assert.match(await page.getByTestId('saved-notice').first().innerText(), /Restart serve/);
    await shot(page, '04-edit-custom-live');
    await page.getByTestId('reset-live').click();
    await waitText(page, 'generated-live', 'https://ultra--default.live.foliwake.test');
    await shot(page, '05-reset-preview-of-result');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    await untilConfig((c) => c.sites.find((s) => s.id === 'ultra').liveHosts === undefined);
    ultra = (await readConfig()).sites.find((s) => s.id === 'ultra');
    assert.equal(ultra.liveHosts, undefined);
    assert.equal(ultra.liveUrl, undefined);
    assert.deepEqual(errors, []);
    await context.close();
  });

  test('hosting domains: impact of every site, explicit confirmation, no partial write on failure, survives restart', async () => {
    const before = await readFile(project.file);
    const api = await apiSignIn(admin);
    const put = (body) => api.put('/api/project/addresses', body);
    const revision = (await api.get('/api/project')).json.revision;
    // Invalid, unconfirmed and colliding saves are refused before anything is written.
    assert.equal((await put({ revision, addresses: { liveDomain: 'Bad Domain', previewDomain: 'p.test' }, confirmImpact: true })).status, 422);
    const unconfirmed = await put({ revision, addresses: { ...ADDRESSES, liveDomain: 'live2.foliwake.test' } });
    assert.equal(unconfirmed.status, 422);
    assert.equal(unconfirmed.json.error.code, 'IMPACT_NOT_CONFIRMED');
    // Managed ultra.preview.legacy.example.test would fall under legacy's explicit preview host.
    const collide = await put({ revision, addresses: { liveDomain: 'live.foliwake.test', previewDomain: 'preview.legacy.example.test' }, confirmImpact: true });
    assert.equal(collide.status, 422, collide.text);
    assert.match(collide.text, /overlaps preview host/);
    assert.deepEqual(await readFile(project.file), before, 'the file is unchanged after refused saves');

    const { page, context, errors } = await openPage();
    await go(page, '#/installation/sites'); // the hosting domains are shared by all sites
    await page.getByRole('button', { name: 'Edit shared settings' }).click();
    const form = page.getByTestId('hosting-domains');
    await form.getByLabel('Live domain').fill('live2.foliwake.test');
    await form.getByRole('button', { name: 'Review impact' }).click();
    await page.getByTestId('address-impact').waitFor();
    assert.match(await page.getByTestId('impact-ultra').innerText(), /ultra--default\.live2\.foliwake\.test/);
    assert.match(await page.getByTestId('impact-gadget').innerText(), /Changes/);
    assert.match(await page.getByTestId('impact-legacy').innerText(), /Unchanged[\s\S]*Keeps its explicit liveHosts, previewBaseHost/);
    const save = form.getByRole('button', { name: 'Save hosting domains' });
    assert.equal(await save.isDisabled(), true, 'saving needs the confirmation');
    await shot(page, '06-domains-impact');
    await form.getByLabel(/Change the addresses of/).check();
    await save.click();
    await form.getByTestId('saved-notice').waitFor();
    const banner = await form.getByTestId('saved-notice').innerText();
    assert.match(banner, /Restart serve/);
    assert.match(banner, /Not done by Foliwake: point DNS/);
    assert.doesNotMatch(banner, /reachable|is live now|provisioned/i);
    assert.deepEqual((await readConfig()).addresses, { ...ADDRESSES, liveDomain: 'live2.foliwake.test' });
    await shot(page, '07-domains-saved');
    assert.deepEqual(errors, []);
    await context.close();

    // Restart: the saved domains and derived addresses are read back from the file.
    await admin.stop();
    admin = await startAdmin(project.file);
    const again = await apiSignIn(admin);
    const projectView = (await again.get('/api/project')).json;
    assert.equal(projectView.addresses.liveDomain, 'live2.foliwake.test');
    const ultra = projectView.sites.find((s) => s.id === 'ultra');
    assert.equal(ultra.addresses.liveUrl, 'https://ultra--default.live2.foliwake.test');
    assert.equal(ultra.addresses.branchUrlExample, 'https://feature-hero--ultra--default.preview.foliwake.test/');
  });
});
