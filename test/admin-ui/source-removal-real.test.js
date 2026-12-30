// A source taken out of a site for good in the dashboard, in a real browser against a REAL `foliwake admin` and a real
// site (test/sources/source-removal-site.js): three sources, two of them old, paused and off live. The whole way, a
// page that is closed in the middle, a plan that changes, one that is blocked, a lost answer, lost removals, and what
// an account that may not do it sees.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { movedSite, removalSite, useFixturePlugins } from '../sources/source-removal-site.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';

const STEP = { timeout: 90_000 };

let browser;

before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

/** The site, its admin server and a signed-in page on Sources. */
async function dashboard(t, { prepare = async () => {}, make = movedSite } = {}) {
  const site = await make(t);
  await prepare(site);
  const admin = await startAdmin(site.file);
  t.after(() => admin.stop());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  /** `isTab`: another tab of the browser that is signed in already. */
  const open = async ({ isTab = false } = {}) => {
    const page = await context.newPage();
    const problems = [];
    const sent = [];
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('request', (request) => {
      const name = /\/(sources\.remove|channels\.[a-z]+|publish)$/.exec(request.url())?.[1];
      if (name && request.method() === 'POST') sent.push({ name, body: request.postDataJSON() });
    });
    if (!isTab) await signInBrowser(page, admin);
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

/** Holds what the page asks about the running preview; the answer lets it go on. */
async function holdPreview({ page }) {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  await page.route(/\/api\/rpc\/operations\.get\?/, async (route) => {
    await released;
    await route.continue();
  });
  return release;
}

/**
 * Holds the first request to `pattern` until it is released, then ends it with `end`; others pass. Not with `times: 1`:
 * a route that is used up stops the interception, and the browser lets go of what is held.
 */
async function holdFirst(page, pattern, end) {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const asked = page.waitForRequest(pattern, STEP);
  let count = 0;
  await page.route(pattern, async (route) => {
    count += 1;
    if (count > 1) return route.continue();
    await released;
    return end(route);
  });
  return { asked, release };
}

const previewStep = ({ dialog }) => dialog.locator('[data-step="preview"][data-state="run"]');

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
    assert.deepEqual(view.names(), ['sources.remove', 'channels.preview', 'sources.remove']);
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
    await first.page.route('**/api/rpc/channels.preview', () => {});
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
    assert.deepEqual(second.names(), ['channels.preview', 'sources.remove'], 'the source is out already');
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
    assert.match(
      await view.dialog.getByTestId('removal-again').innerText(),
      /it is another one\. That step was not started/,
    );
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

  test('a second tab finished it: the old question of the first one sends nothing', async (t) => {
    const prepare = async (site) => {
      await site.remove('drive', (await site.plan('drive')).expect);
    };
    const { site, open } = await dashboard(t, { prepare });
    const [first, second] = [await open(), await open({ isTab: true })];
    for (const view of [first, second]) {
      await leftOf(view, 'drive', 'unfinished').getByRole('button').click();
      await bodyIn(view, 'asking').waitFor(STEP);
    }
    await agree(second, 'drive');
    await bodyIn(second, 'ended').waitFor(STEP);
    const theirs = await site.previewNow();
    await agree(first, 'drive');
    await bodyIn(first, 'ended').waitFor(STEP);
    assert.equal(await site.previewNow(), theirs, 'the preview of the second tab stays');
    assert.deepEqual(first.names(), [], 'the plan is read again first');
  });

  test('hidden while it works: a draft of another source stays, and is saved with the settings of now', async (t) => {
    const { site, open } = await dashboard(t);
    const view = await open();
    const { page, dialog } = view;
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await dialog.getByRole('button', { name: 'Hide' }).click();
    await page.locator('li[data-removed-source="drive"][data-state="working"]').waitFor();
    await page.locator('li[data-source="git"]').getByTestId('source-menu-button').click();
    await page.locator('li[data-source="git"]').getByRole('button', { name: 'Edit settings' }).click();
    const name = page.getByRole('textbox', { name: 'Display name' });
    await name.fill('Handbook');
    release();
    await page.locator('li[data-removed-source="drive"][data-state="waiting"]').waitFor({ ...STEP, state: 'attached' });
    assert.equal(await name.inputValue(), 'Handbook', 'the draft is where it was');
    assert.equal(await name.evaluate((field) => field === document.activeElement), true, 'and so is the focus');
    await page.getByRole('button', { name: 'Save source settings' }).click();
    await page.locator('li[data-source="git"]').getByText('Handbook').waitFor(STEP);
    const [{ sources }] = (await site.readSettings()).sites;
    assert.deepEqual(
      sources.map(({ id, displayName }) => [id, displayName]),
      [
        ['git', 'Handbook'],
        ['docs', undefined],
      ],
    );
    assert.deepEqual(view.problems, []);
  });

  test('the draft is of a source somebody else changed meanwhile: it is refused, and overwrites nothing', async (t) => {
    const { site, open } = await dashboard(t);
    const view = await open();
    const { page, dialog } = view;
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await dialog.getByRole('button', { name: 'Hide' }).click();
    await page.locator('li[data-source="git"]').getByTestId('source-menu-button').click();
    await page.locator('li[data-source="git"]').getByRole('button', { name: 'Edit settings' }).click();
    const name = page.getByRole('textbox', { name: 'Display name' });
    await name.fill('Mine');
    const settings = await site.readSettings();
    settings.sites[0].sources.find(({ id }) => id === 'git').displayName = 'Theirs';
    await site.writeSettings(settings);
    release();
    // Their change is asked about; the page reads the settings again once nobody looks at the removal.
    await page
      .locator('li[data-removed-source="drive"][data-state="unfinished"]')
      .waitFor({ ...STEP, state: 'attached' });
    await page.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('conflict').waitFor(STEP);
    assert.equal(await name.inputValue(), 'Mine');
    const [{ sources }] = (await site.readSettings()).sites;
    assert.equal(sources.find(({ id }) => id === 'git').displayName, 'Theirs');
  });

  /** A second site `b` in the settings. */
  const addSite = async (site) => {
    const settings = await site.readSettings();
    const [entry] = settings.sites;
    const other = {
      ...entry,
      id: 'b',
      stateDir: './state/b',
      liveHosts: ['b.localhost'],
      sources: [entry.sources[0]],
    };
    settings.sites.push({
      ...other,
      previewBaseHost: 'preview.b.localhost',
      storage: { ...entry.storage, bucket: 'site-b' },
    });
    await site.writeSettings(settings);
  };

  for (const answer of ['is answered', 'fails']) {
    test(`checks of a site end after another one was opened, whose read ${answer}: only that one is shown`, async (t) => {
      const { admin, open } = await dashboard(t, { prepare: addSite });
      const { page, problems } = await open();
      const check = await holdFirst(page, '**/api/sites/a/checks/storage-access', (route) => route.continue());
      await page.getByTestId('sources-more').locator('summary').click();
      await page.getByRole('button', { name: 'Check connections' }).click();
      await check.asked;
      const failed = { status: 500, json: { error: { code: 'INTERNAL', message: 'Site b cannot be read.' } } };
      const ofB = await holdFirst(page, '**/api/sites/b', (route) =>
        answer === 'fails' ? route.fulfill(failed) : route.continue(),
      );
      await page.goto(`${admin.origin}/#/sites/b/sources`);
      await ofB.asked;
      let readsOfA = 0;
      page.on('request', (request) => (readsOfA += new URL(request.url()).pathname === '/api/sites/a' ? 1 : 0));
      check.release();
      await page.getByText('Read-only checks finished.', { exact: false }).first().waitFor(STEP);
      assert.equal(readsOfA, 0, 'the site that was left is not read again');
      ofB.release();
      const shown = answer === 'fails' ? page.getByText('Site b cannot be read.') : page.getByTestId('source-list');
      await shown.first().waitFor(STEP);
      assert.deepEqual(problems, []);
    });
  }

  test('a new site without storage is not told that something could not be read', async (t) => {
    const { open } = await dashboard(t, { make: (test) => removalSite(test, { sources: [], folder: true }) });
    const { page } = await open();
    const refused = page.waitForResponse(/\/api\/rpc\/sources\.removePlan\?/, STEP);
    await page.reload();
    assert.equal((await (await refused).json()).error.data.coreError.code, 'STORE_MISSING');
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByTestId('removed-sources-failed').count(), 0);
    // An outage is told.
    const coreError = { code: 'STORE_UNAVAILABLE', message: 'The storage did not answer.' };
    const answer = { status: 503, json: { error: { message: coreError.message, data: { coreError } } } };
    await page.route(/\/api\/rpc\/sources\.removePlan\?/, (route) => route.fulfill(answer));
    await page.reload();
    await page.getByTestId('removed-sources-failed').waitFor(STEP);
  });

  test('another site is opened while it works: it goes on, and is told on its own site only', async (t) => {
    const { site, admin, open } = await dashboard(t, { prepare: addSite });
    const view = await open();
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await view.dialog.getByRole('button', { name: 'Hide' }).click();
    await view.page.goto(`${admin.origin}/#/sites/b/sources`);
    await view.page.getByRole('region', { name: 'Sources of b' }).waitFor(STEP);
    assert.equal(await view.page.locator('[data-removed-source="drive"]').count(), 0);
    release();
    const deadline = Date.now() + STEP.timeout;
    while ((await site.plan('drive')).next !== 'wait') {
      assert.ok(Date.now() < deadline, 'it did not go on');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(await view.page.getByTestId('removal-dialog').count(), 0);
    await view.page.goto(`${admin.origin}/#/sites/a/sources`);
    await leftOf(view, 'drive', 'waiting').waitFor(STEP);
    assert.equal(await view.page.locator('li[data-source="drive"]').count(), 0);
  });

  test('what is left cannot be read: a removal that works stays on the screen, with «Try again»', async (t) => {
    const { open } = await dashboard(t);
    const view = await open();
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await view.page.route(/\/api\/rpc\/sources\.list\?/, (route) => route.abort());
    await view.dialog.getByRole('button', { name: 'Hide' }).click();
    // The site is read again when another job of the dashboard ends; here by going away and back.
    await view.page.getByRole('link', { name: 'History' }).click();
    await view.page.getByRole('link', { name: 'Sources', exact: true }).click();
    await view.page.getByTestId('removed-sources-failed').waitFor(STEP);
    await leftOf(view, 'drive', 'working').waitFor(STEP);
    await view.page.unroute(/\/api\/rpc\/sources\.list\?/);
    release();
    await view.page.getByRole('button', { name: 'Try again' }).click();
    await leftOf(view, 'drive', 'waiting').waitFor(STEP);
  });

  test('the settings cannot be read after a hidden removal: its row stays, «Try again» reads it all', async (t) => {
    const { open } = await dashboard(t);
    const view = await open();
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await view.page.route('**/api/project', (route) => route.abort());
    await view.dialog.getByRole('button', { name: 'Hide' }).click();
    release();
    await leftOf(view, 'drive', 'unread').waitFor(STEP);
    assert.match(await leftOf(view, 'drive').innerText(), /what is left could not be read/);
    assert.equal(await view.page.locator('li[data-source="drive"]').count(), 0, 'it is out of the site');
    await view.page.unroute('**/api/project');
    await view.page.getByRole('button', { name: 'Try again' }).click();
    await leftOf(view, 'drive', 'waiting').waitFor(STEP);
    assert.equal(await view.page.getByTestId('removed-sources-failed').count(), 0);
  });

  test('what the account may do cannot be read: the removal that ended is not «Reading…» for good', async (t) => {
    const { admin, open } = await dashboard(t);
    const view = await open();
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await view.dialog.getByRole('button', { name: 'Hide' }).click();
    await view.page.goto(`${admin.origin}/#/sites/a/history`);
    await view.page.route(/\/api\/rpc\/sites\.access\?/, (route) => route.abort());
    await view.sources();
    release();
    const failed = view.page.getByTestId('removed-sources-failed');
    await failed.getByText(/What your account may do here could not be read/).waitFor(STEP);
    await leftOf(view, 'drive', 'unread').waitFor(STEP);
    await view.page.unroute(/\/api\/rpc\/sites\.access\?/);
    await failed.getByRole('button', { name: 'Try again' }).click();
    await leftOf(view, 'drive', 'waiting').waitFor(STEP);
    assert.equal(await failed.count(), 0);
  });

  for (const answer of ['fails', 'tells of the old settings']) {
    test(`a read of the site from before the removal ended ${answer}: an open draft stays`, async (t) => {
      const { open } = await dashboard(t);
      const view = await open();
      const { page } = view;
      const release = await holdPreview(view);
      await askToRemove(view, 'drive');
      await agree(view, 'drive');
      await previewStep(view).waitFor(STEP);
      await view.dialog.getByRole('button', { name: 'Hide' }).click();
      const old = await page.evaluate(() => fetch('/api/sites/a').then((response) => response.json()));
      // An update that ends reads the site again; that read is the slow one.
      const slow = await holdFirst(page, '**/api/sites/a', (route) =>
        answer === 'fails' ? route.abort() : route.fulfill({ json: old }),
      );
      const outcome = answer === 'fails' ? 'requestfailed' : 'requestfinished';
      await page.locator('li[data-source="git"]').getByTestId('source-menu-button').click();
      await page.getByRole('button', { name: 'Update', exact: true }).click();
      const request = await slow.asked;
      const arrived = page.waitForEvent(outcome, { predicate: (one) => one === request, ...STEP });
      release();
      await page
        .locator('li[data-removed-source="drive"]:not([data-state="working"], [data-state="reading"])')
        .waitFor(STEP);
      await page.locator('li[data-source="git"]').getByTestId('source-menu-button').click();
      await page.locator('li[data-source="git"]').getByRole('button', { name: 'Edit settings' }).click();
      const name = page.getByRole('textbox', { name: 'Display name' });
      await name.fill('Handbook');
      slow.release();
      await arrived;
      // Two frames later the page has drawn whatever it made of the answer.
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      assert.equal(await name.inputValue(), 'Handbook');
      assert.deepEqual(view.problems, []);
    });
  }

  test('an open draft stays when a second read of the site would fail', async (t) => {
    const { open } = await dashboard(t);
    const view = await open();
    const { page } = view;
    const release = await holdPreview(view);
    await askToRemove(view, 'drive');
    await agree(view, 'drive');
    await previewStep(view).waitFor(STEP);
    await view.dialog.getByRole('button', { name: 'Hide' }).click();
    await page.locator('li[data-source="git"]').getByTestId('source-menu-button').click();
    await page.locator('li[data-source="git"]').getByRole('button', { name: 'Edit settings' }).click();
    const name = page.getByRole('textbox', { name: 'Display name' });
    await name.fill('Handbook');
    let reads = 0;
    await page.route('**/api/sites/a', (route) => ((reads += 1) === 1 ? route.continue() : route.abort()));
    release();
    await leftOf(view, 'drive', 'waiting').waitFor({ ...STEP, state: 'attached' });
    await page.waitForLoadState('networkidle');
    assert.equal(await name.inputValue(), 'Handbook');
    assert.equal(reads, 1, 'read once');
  });

  test('older copies of the settings and of the state folder: the lost removal is found', async (t) => {
    const prepare = async (site) => {
      const before = await site.readSettings();
      await site.remove('docs', (await site.plan('docs')).expect);
      await site.startPreview();
      await site.writeSettings(before);
      site.sql("DELETE FROM retired_sources WHERE source = 'docs'");
    };
    const { site, open } = await dashboard(t, { prepare });
    const view = await open();
    await leftOf(view, 'docs', 'repair').getByRole('button').click();
    await view.dialog.getByTestId('removal-repair-yes').click();
    await bodyIn(view, 'asking').waitFor(STEP);
    await view.dialog.getByTestId('removal-again').waitFor(STEP);
    assert.notEqual((await site.plan('docs')).retired, undefined);
  });

  /** Answers the plans of this page with what `next` gives. */
  const planned = (view, next) =>
    view.page.route(/\/api\/rpc\/sources\.(removePlan\?|remove$)/, (route) => {
      const plan = { site: 'a', source: 'drive', plugin: 'fixture-pages', next: 'remove', inSettings: true };
      const expect = { revision: 'r', preview: null, repair: [] };
      const none = { pages: { live: 0, previewOnly: 0, owned: 0 }, credentials: [], refusals: [], warnings: [] };
      const files = { snapshots: 0, bytes: 0, removableAfter: null };
      return route.fulfill({ json: { result: { data: { ...plan, expect, ...none, files, ...next(route) } } } });
    });

  test('blocked after a repair: the dialog says what was done, and not that nothing was changed', async (t) => {
    const { open } = await dashboard(t);
    const view = await open();
    const refusals = [{ code: 'SOURCE_REMOVE_ENABLED', message: 'Pause it first.', pages: [], more: 0 }];
    await planned(view, (route) => {
      if (route.request().method() === 'POST') return { next: 'blocked', refusals };
      return { expect: { revision: 'r', preview: null, repair: ['docs'] } };
    });
    await askToRemove(view, 'drive');
    await view.dialog.getByTestId('removal-repair-yes').click();
    await bodyIn(view, 'ended').waitFor(STEP);
    const text = await view.dialog.innerText();
    assert.match(text, /The lost removals were written back\. That stays\./);
    assert.match(text, /Pause it first\./);
    assert.doesNotMatch(text, /Nothing was changed/);
  });

  test('on a phone: nothing is wider than the screen, with a long id and a long name', async (t) => {
    const long = `drive-${'x'.repeat(58)}`;
    const prepare = async (site) => {
      const settings = await site.readSettings();
      settings.sites[0].sources.find(({ id }) => id === 'drive').displayName = 'N'.repeat(60);
      await site.writeSettings(settings);
    };
    const { open } = await dashboard(t, { prepare });
    const view = await open();
    await view.page.setViewportSize({ width: 390, height: 844 });
    let repair = [long];
    await planned(view, () => ({ credentials: [long], expect: { revision: 'r', preview: null, repair } }));
    for (const title of [/^Write back lost removals/, /^Remove N{60} \(drive\) for good/]) {
      await askToRemove(view, 'drive');
      await bodyIn(view, 'asking').waitFor(STEP);
      assert.match(await view.dialog.getByRole('heading', { level: 2 }).innerText(), title);
      const wider = await view.dialog.evaluate((dialog) => dialog.scrollWidth - dialog.clientWidth);
      assert.ok(wider <= 0, `${wider} px wider`);
      assert.match(await view.dialog.getByRole('status').innerText(), /The plan is shown/);
      const body = view.dialog.getByTestId('removal-body');
      assert.equal(await body.evaluate((element) => element === document.activeElement), true);
      await view.dialog.getByRole('button', { name: 'Cancel' }).click();
      repair = [];
    }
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
