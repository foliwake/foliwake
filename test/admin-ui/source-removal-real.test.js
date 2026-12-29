// A source taken out of a site for good in the dashboard, in a real browser against a REAL `foliwake admin` and a real
// site (test/sources/source-removal-site.js): three sources, two of them old, paused and off live. The whole way, a
// page that is closed in the middle, a plan that changes, one that is blocked, a lost answer, lost removals, and what
// an account that may not do it sees.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { movedSite, useFixturePlugins } from '../sources/source-removal-site.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';

const STEP = { timeout: 90_000 };

let browser;

before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

/** The site, its admin server and a signed-in page on Sources. */
async function dashboard(t, { prepare = async () => {} } = {}) {
  const site = await movedSite(t);
  await prepare(site);
  const admin = await startAdmin(site.file);
  t.after(() => admin.stop());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const open = async () => {
    const page = await context.newPage();
    const problems = [];
    const sent = [];
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('request', (request) => {
      const name = /\/(sources\.remove|channels\.[a-z]+|preview|publish)$/.exec(request.url())?.[1];
      if (name && request.method() === 'POST') sent.push({ name, body: request.postDataJSON() });
    });
    await signInBrowser(page, admin);
    const names = () => sent.map((one) => one.name);
    const sources = async () => {
      await page.goto(`${admin.origin}/#/sites/a/sources`);
      await page.getByTestId('source-list').waitFor();
    };
    await sources();
    return { page, problems, sent, names, sources, dialog: page.getByTestId('removal-dialog') };
  };
  return { site, admin, open };
}

async function askToRemove({ page }, source) {
  await page.locator(`li[data-source="${source}"]`).getByTestId('source-menu-button').click();
  await page.getByRole('button', { name: 'Remove source…' }).click();
}

async function agree({ dialog }, source) {
  await dialog.getByTestId('removal-confirm-id').fill(source);
  await dialog.getByTestId('removal-yes').click();
}

const bodyIn = ({ dialog }, state) => dialog.locator(`[data-testid="removal-body"][data-state="${state}"]`);
const leftOf = ({ page }, source, state) =>
  page.locator(`li[data-removed-source="${source}"]${state ? `[data-state="${state}"]` : ''}`);

describe('a source is taken out in the dashboard', { timeout: 600_000 }, () => {
  useFixturePlugins();

  test('the whole way: plan, the id typed, remove, preview, compare, and when the files go', async (t) => {
    const { site, open } = await dashboard(t);
    const [live, preview] = [await site.liveNow(), await site.previewNow()];
    const view = await open();
    await askToRemove(view, 'drive');
    const { dialog, page } = view;
    await bodyIn(view, 'asking').waitFor();
    assert.match(await dialog.getByTestId('removal-goes').innerText(), /3 preview pages\nIts files on this server/);
    assert.match(await dialog.getByTestId('removal-stays').innerText(), /REMOVAL_DRIVE_TOKEN/);
    assert.match(await dialog.getByTestId('removal-warnings').innerText(), /cannot be undone/);
    assert.equal(await dialog.getByTestId('removal-yes').isDisabled(), true, 'the id is not typed yet');
    await dialog.getByTestId('removal-confirm-id').fill('docs');
    assert.equal(await dialog.getByTestId('removal-yes').isDisabled(), true, 'another source');
    const { expect } = await site.plan('drive');
    await dialog.getByTestId('removal-confirm-id').fill('drive');
    await dialog.getByTestId('removal-yes').dblclick();
    await bodyIn(view, 'ended').waitFor(STEP);
    assert.match(
      await dialog.innerText(),
      /Its files go on \d+ \w+( \d+)? or soon after\. There is nothing left to do here\./,
    );
    assert.deepEqual(view.names(), ['sources.remove', 'preview', 'sources.remove']);
    assert.deepEqual(view.sent[0].body, { site: 'a', source: 'drive', expect }, 'exactly the plan that was shown');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await leftOf(view, 'drive', 'waiting').waitFor(STEP);
    assert.equal(await page.locator('li[data-source="drive"]').count(), 0);
    await page.waitForFunction(() => document.activeElement?.dataset.removedName === 'drive');
    const plan = await site.plan('drive');
    assert.deepEqual([plan.next, plan.preview.checked], ['wait', true]);
    assert.match(plan.retired.by, /^account:/, 'who did it is recorded');
    assert.notEqual(await site.previewNow(), preview);
    assert.equal(await site.liveNow(), live, 'nothing was published');
    assert.deepEqual(view.problems, []);
  });

  test('a page closed in the middle: Sources says so, and goes on without repeating a step', async (t) => {
    const { site, open } = await dashboard(t);
    const first = await open();
    await first.page.route('**/api/sites/a/preview', () => {});
    await askToRemove(first, 'drive');
    await agree(first, 'drive');
    await first.dialog.locator('[data-step="preview"][data-state="run"]').waitFor(STEP);
    await first.page.close();
    assert.equal((await site.plan('drive')).next, 'preview');
    const second = await open();
    const row = leftOf(second, 'drive', 'unfinished');
    await row.getByText('Removal not finished').waitFor(STEP);
    await row.getByRole('button', { name: 'Go on… with drive' }).click();
    await second.dialog.getByRole('heading', { name: 'Finish the removal of drive?' }).waitFor();
    await agree(second, 'drive');
    await bodyIn(second, 'ended').waitFor(STEP);
    assert.deepEqual(second.names(), ['preview', 'sources.remove'], 'the source is out already');
    assert.equal((await site.plan('drive')).next, 'wait');
  });

  test('settings that change under the question: the new plan is shown and asked about again', async (t) => {
    const { site, open } = await dashboard(t);
    const view = await open();
    await askToRemove(view, 'drive');
    await bodyIn(view, 'asking').waitFor();
    const settings = await site.readSettings();
    settings.sites[0].sources[0].displayName = 'Handbook';
    await site.writeSettings(settings);
    await agree(view, 'drive');
    await view.dialog.getByTestId('removal-again').waitFor(STEP);
    assert.match(await view.dialog.getByTestId('removal-again').innerText(), /settings changed since they were read/);
    assert.equal(await view.dialog.getByTestId('removal-confirm-id').inputValue(), '', 'the old answer is gone');
    assert.equal((await site.plan('drive')).retired, undefined, 'nothing was written');
    await agree(view, 'drive');
    await bodyIn(view, 'ended').waitFor(STEP);
    assert.equal((await site.plan('drive')).next, 'wait');
  });

  test('a page of it is live: the reason with the page, and no button', async (t) => {
    const prepare = async (site) => {
      await site.startPublish([site.idsOf('drive')[0]]);
    };
    const { site, open } = await dashboard(t, { prepare });
    const view = await open();
    await askToRemove(view, 'drive');
    const refusal = view.dialog.locator('[data-code="SOURCE_REMOVE_PAGES_LIVE"]');
    await refusal.waitFor(STEP);
    assert.match(await refusal.innerText(), /Take them off live first/);
    const link = refusal.getByRole('link', { name: '/drive/d1' });
    assert.equal(await link.getAttribute('href'), `#/sites/a/pages/${site.idsOf('drive')[0]}`);
    assert.equal(await view.dialog.getByTestId('removal-yes').count(), 0);
    assert.deepEqual(view.names(), []);
  });

  test('a lost answer: the plan is read, and nothing is sent twice', async (t) => {
    const { site, open } = await dashboard(t);
    const view = await open();
    await view.page.route('**/api/rpc/sources.remove', async (route) => {
      await route.fetch();
      await route.abort();
    });
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await view.dialog.getByTestId('removal-again').waitFor(STEP);
    assert.match(await view.dialog.innerText(), /Finish the removal of Fixture pages \(drive\)\?/);
    assert.match(await view.dialog.getByTestId('removal-again').innerText(), /Nothing was sent twice/);
    assert.deepEqual(view.names(), ['sources.remove']);
    assert.notEqual((await site.plan('drive')).retired, undefined);
  });

  test('lost removals: a question of their own, then the plan of the source itself', async (t) => {
    const prepare = async (site) => {
      await site.remove('docs', (await site.plan('docs')).expect);
      await site.startPreview();
      site.sql("DELETE FROM retired_sources WHERE source = 'docs'");
    };
    const { site, open } = await dashboard(t, { prepare });
    const view = await open();
    await leftOf(view, 'docs', 'repair').waitFor(STEP);
    await askToRemove(view, 'drive');
    await view.dialog.getByRole('heading', { name: 'Write back lost removals?' }).waitFor(STEP);
    assert.match(await view.dialog.innerText(), /This is a repair, not a removal/);
    assert.equal(await view.dialog.getByTestId('removal-confirm-id').count(), 0);
    await view.dialog.getByTestId('removal-repair-yes').click();
    await view.dialog.getByRole('heading', { name: 'Remove Fixture pages (drive) for good?' }).waitFor(STEP);
    assert.deepEqual(view.sent[0].body.expect.repair, ['docs']);
    assert.equal(view.names().length, 1);
    assert.equal((await site.plan('drive')).retired, undefined, 'the repair removed nothing');
    assert.notEqual((await site.plan('docs')).retired, undefined);
  });

  test('an account that may not remove sources reads who can', async (t) => {
    const { open } = await dashboard(t);
    const view = await open();
    const access = { site: 'a', installation: false, role: 'developer', live: true, actions: { 'site.admin': false } };
    await view.page.route(/\/api\/rpc\/sites\.access\?/, (route) =>
      route.fulfill({ json: { result: { data: access } } }),
    );
    await view.page.reload();
    const row = view.page.locator('li[data-source="drive"]');
    await row.getByTestId('source-menu-button').click();
    await row.getByRole('button', { name: 'Resume…' }).waitFor();
    assert.equal(await view.page.getByRole('button', { name: 'Remove source…' }).count(), 0);
    await view.page.keyboard.press('Escape');
    await row.locator('[data-open-source="drive"]').click();
    const who = view.page.getByTestId('source-remove-who-drive');
    assert.match(await who.innerText(), /Only an admin of this site can remove a source for good\./);
  });
});
